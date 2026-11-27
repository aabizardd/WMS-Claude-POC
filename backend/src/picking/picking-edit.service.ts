import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryService } from '../inventory/inventory.service';
import { usableBinStockWhere } from '../common/frozen-bins';
import { inScope } from '../common/warehouse-scope';
import type { EditPickingDto } from './dto/edit-picking.dto';
import type { WarehouseScope } from './picking.service';

const EPS = 1e-9;

/** A picking can hold hundreds of lines: room for the reads and the stock moves. */
const EDIT_TX_OPTIONS = { maxWait: 10_000, timeout: 60_000 };

// Same as generating a picking: more may only be taken from a document that is still pickable.
const SO_PICKABLE = ['Pending Fulfillment', 'Pending Billing/Partially Fulfilled'];
const TO_PICKABLE = ['Pending Fulfillment', 'Pending Receipt/Partially Fulfilled', 'Partially Fulfilled'];

/** One line of the picking's SO / TO, whichever it came from. */
interface SourceLine {
  id: string;
  lineNumber: number;
  itemName: string | null;
  materialId: string | null;
  materialCode: string | null;
  materialName: string | null;
  uom: string | null;
  /** Qty on the document. */
  quantity: number;
  /** Not yet in any picking. */
  remainingQty: number;
}

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;

const stockKey = (materialCode: string, binId: string | null) => `${materialCode}|${binId ?? ''}`;

/**
 * Edit an Open picking's lines: change a line's qty, bin or picker, add a line
 * or remove one. Every line must come from the picking's own SO / TO, and a
 * document line can never be picked beyond its qty: what this picking already
 * holds plus what is still remaining on it. Stock reservations and the
 * document's remaining qty move by the difference only.
 */
@Injectable()
export class PickingEditService {
  private readonly logger = new Logger(PickingEditService.name);

  constructor(
    private prisma: PrismaService,
    private inventory: InventoryService,
  ) {}

  private async loadPicking(db: Db, id: string, scope: WarehouseScope) {
    const pk = await db.picking.findUnique({
      where: { id },
      include: {
        items: { orderBy: { createdAt: 'asc' }, include: { picker: { select: { name: true } } } },
        salesOrder: { select: { id: true, tranId: true, outboundId: true, oracleId: true, statusName: true, customerName: true } },
        transferOrder: { select: { id: true, tranId: true, outboundId: true, oracleId: true, statusName: true, toLocationName: true } },
        warehouse: { select: { id: true, name: true } },
      },
    });
    if (!pk || (scope.role !== 'admin' && !inScope(scope, pk.warehouseId))) {
      throw new NotFoundException(`Picking ${id} not found`);
    }
    return pk;
  }

  /** Only a picking nobody has started: Open, and no line has any progress. */
  private editBlock(pk: { status: string; items: { actualQty: number; qtyIssue: number; qualityIssue: number }[] }) {
    if (pk.status !== 'Open') return `Only an Open picking can be edited (current: ${pk.status})`;
    if (pk.items.some((it) => it.actualQty + it.qtyIssue + it.qualityIssue > EPS)) {
      return 'Picking has already started on this document';
    }
    return null;
  }

  private async sourceLines(db: Db, pk: { salesOrderId: string | null; transferOrderId: string | null }) {
    if (pk.salesOrderId) {
      const rows = await db.salesOrderItem.findMany({
        where: { salesOrderId: pk.salesOrderId },
        orderBy: { lineNumber: 'asc' },
        include: {
          material: { select: { materialCode: true, materialName: true, primaryUom: { select: { uomCode: true } } } },
        },
      });
      return rows.map<SourceLine>((r) => ({
        id: r.id,
        lineNumber: r.lineNumber,
        itemName: r.itemName,
        materialId: r.materialId,
        materialCode: r.material?.materialCode ?? null,
        materialName: r.material?.materialName ?? null,
        uom: r.material?.primaryUom?.uomCode ?? null,
        quantity: r.quantity,
        remainingQty: r.remainingQty,
      }));
    }
    if (pk.transferOrderId) {
      const rows = await db.transferOrderItem.findMany({
        where: { transferOrderId: pk.transferOrderId },
        orderBy: { lineNumber: 'asc' },
      });
      const ids = [...new Set(rows.map((r) => r.materialId).filter((x): x is string => !!x))];
      const mats = ids.length
        ? await db.material.findMany({
            where: { id: { in: ids } },
            select: { id: true, materialCode: true, materialName: true, primaryUom: { select: { uomCode: true } } },
          })
        : [];
      const byId = new Map(mats.map((m) => [m.id, m]));
      return rows.map<SourceLine>((r) => {
        const m = r.materialId ? byId.get(r.materialId) : undefined;
        return {
          id: r.id,
          lineNumber: r.lineNumber,
          itemName: r.itemName,
          materialId: r.materialId,
          materialCode: m?.materialCode ?? null,
          materialName: m?.materialName ?? null,
          uom: m?.primaryUom?.uomCode ?? null,
          quantity: r.quantity,
          remainingQty: r.remainingQty,
        };
      });
    }
    return [];
  }

  /** Qty this picking holds, per document line and per material + bin. */
  private held(items: { salesOrderItemId: string | null; transferOrderItemId: string | null; materialCode: string | null; binId: string | null; requestQty: number }[]) {
    const bySource = new Map<string, number>();
    const byStock = new Map<string, number>();
    for (const it of items) {
      const src = it.salesOrderItemId ?? it.transferOrderItemId;
      if (src) bySource.set(src, (bySource.get(src) ?? 0) + it.requestQty);
      if (it.materialCode) {
        const k = stockKey(it.materialCode, it.binId);
        byStock.set(k, (byStock.get(k) ?? 0) + it.requestQty);
      }
    }
    return { bySource, byStock };
  }

  /** Everything the Edit form needs: the document's lines with their limits and bins, and the current lines. */
  async editable(id: string, scope: WarehouseScope) {
    const pk = await this.loadPicking(this.prisma, id, scope);
    const lines = await this.sourceLines(this.prisma, pk);
    const held = this.held(pk.items);
    const codes = [...new Set(lines.map((l) => l.materialCode).filter((c): c is string => !!c))];

    // Bins with usable stock, plus what this picking reserves in them (it is given back on edit).
    const invs = codes.length
      ? await this.prisma.inventoryManagement.findMany({
          where: { warehouseId: pk.warehouseId, materialCode: { in: codes } },
          include: {
            binStocks: { where: usableBinStockWhere(), include: { bin: { select: { id: true, binLabel: true } } } },
          },
        })
      : [];
    const binsByCode = new Map<string, { bin_id: string | null; bin_label: string | null; avail_qty: number }[]>();
    for (const inv of invs) {
      const bins = inv.binStocks
        .map((bs) => ({
          bin_id: bs.binId,
          bin_label: bs.bin?.binLabel ?? null,
          avail_qty: bs.availQty + (held.byStock.get(stockKey(inv.materialCode, bs.binId)) ?? 0),
        }))
        // Stock without a bin cannot be picked from.
        .filter((b) => b.bin_id && b.avail_qty > EPS)
        .sort((a, b) => b.avail_qty - a.avail_qty);
      binsByCode.set(inv.materialCode, bins);
    }

    const isTransfer = pk.sourceType === 'TRANSFER_ORDER';
    const docStatus = (isTransfer ? pk.transferOrder?.statusName : pk.salesOrder?.statusName) ?? null;
    const block = this.editBlock(pk);
    return {
      id: pk.id,
      picking_id: pk.pickingCode,
      source_type: pk.sourceType,
      source_number: pk.salesOrder?.tranId ?? pk.transferOrder?.tranId ?? null,
      outbound_id: pk.salesOrder?.outboundId ?? pk.transferOrder?.outboundId ?? null,
      erp_doc_id: pk.salesOrder?.oracleId ?? pk.transferOrder?.oracleId ?? null,
      customer: pk.salesOrder?.customerName ?? pk.transferOrder?.toLocationName ?? null,
      warehouse: pk.warehouse,
      status: pk.status,
      doc_status: docStatus,
      can_edit: !block,
      edit_block: block,
      // A document no longer pickable: lines can be cut or moved, not raised.
      can_add: (isTransfer ? TO_PICKABLE : SO_PICKABLE).includes(docStatus ?? ''),
      lines: lines.map((l) => {
        const inPicking = held.bySource.get(l.id) ?? 0;
        return {
          id: l.id,
          line_number: l.lineNumber,
          item_name: l.itemName,
          material_code: l.materialCode,
          material_name: l.materialName,
          uom: l.uom,
          quantity: l.quantity,
          remaining_qty: l.remainingQty,
          in_picking: inPicking,
          // The most this picking may hold of the line.
          max_qty: inPicking + Math.max(0, l.remainingQty),
          available_bins: l.materialCode ? (binsByCode.get(l.materialCode) ?? []) : [],
        };
      }),
      items: pk.items.map((it) => ({
        id: it.id,
        source_item_id: it.salesOrderItemId ?? it.transferOrderItemId,
        bin_id: it.binId,
        request_qty: it.requestQty,
        picker_id: it.pickerId,
        // Kept as an option even when no longer in the warehouse's picker list.
        picker_name: it.picker?.name ?? null,
      })),
    };
  }

  async update(id: string, dto: EditPickingDto, scope: WarehouseScope) {
    const result = await this.prisma.$transaction(async (tx) => {
      const pk = await this.loadPicking(tx, id, scope);
      const block = this.editBlock(pk);
      if (block) throw new BadRequestException(block);

      const isTransfer = pk.sourceType === 'TRANSFER_ORDER';
      const docLabel = isTransfer ? 'Transfer Order' : 'Sales Order';
      const lines = await this.sourceLines(tx, pk);
      const lineById = new Map(lines.map((l) => [l.id, l]));
      const oldById = new Map(pk.items.map((it) => [it.id, it]));
      const held = this.held(pk.items);
      const label = (l: SourceLine) => l.materialCode ?? l.itemName ?? `line ${l.lineNumber}`;

      // --- each line on its own --------------------------------------------
      const seenIds = new Set<string>();
      const seenBin = new Set<string>();
      const newBySource = new Map<string, number>();
      for (const row of dto.items) {
        const line = lineById.get(row.sourceItemId);
        if (!line) throw new BadRequestException(`A material is not on ${docLabel} ${pk.salesOrder?.tranId ?? pk.transferOrder?.tranId ?? ''}`.trim());
        if (!line.materialCode) throw new BadRequestException(`${label(line)} has no WMS material — it cannot be picked`);
        if (row.id) {
          if (!oldById.has(row.id)) throw new BadRequestException('A line does not belong to this picking — reload and try again');
          if (seenIds.has(row.id)) throw new BadRequestException('A line appears twice');
          seenIds.add(row.id);
        }
        const binKey = `${line.id}|${row.binId}`;
        if (seenBin.has(binKey)) throw new BadRequestException(`The same bin is chosen more than once for ${label(line)}`);
        seenBin.add(binKey);
        newBySource.set(line.id, (newBySource.get(line.id) ?? 0) + row.requestQty);
      }

      // --- per document line: never past its qty -----------------------------
      const docStatus = (isTransfer ? pk.transferOrder?.statusName : pk.salesOrder?.statusName) ?? '';
      const pickable = (isTransfer ? TO_PICKABLE : SO_PICKABLE).includes(docStatus);
      const sourceDelta = new Map<string, number>();
      for (const line of lines) {
        const before = held.bySource.get(line.id) ?? 0;
        const after = newBySource.get(line.id) ?? 0;
        const max = before + Math.max(0, line.remainingQty);
        if (after > max + EPS) {
          throw new BadRequestException(
            `${label(line)}: qty ${after} exceeds what the ${docLabel} still allows (${max} of ${line.quantity} requested)`,
          );
        }
        if (after > before + EPS && !pickable) {
          throw new BadRequestException(`${docLabel} is "${docStatus || '—'}": quantities can be lowered, not raised`);
        }
        if (Math.abs(after - before) > EPS) sourceDelta.set(line.id, after - before);
      }

      // --- stock: only the difference per material + bin ---------------------
      const newByStock = new Map<string, number>();
      for (const row of dto.items) {
        const k = stockKey(lineById.get(row.sourceItemId)!.materialCode!, row.binId);
        newByStock.set(k, (newByStock.get(k) ?? 0) + row.requestQty);
      }
      const stockKeys = new Set([...held.byStock.keys(), ...newByStock.keys()]);
      const codes = [...new Set([...stockKeys].map((k) => k.split('|')[0]))];
      const invs = await tx.inventoryManagement.findMany({
        where: { warehouseId: pk.warehouseId, materialCode: { in: codes } },
        include: { binStocks: true },
      });
      const invByCode = new Map(invs.map((i) => [i.materialCode, i]));
      const stockDelta: { inventoryId: string; binId: string | null; qty: number }[] = [];
      for (const k of stockKeys) {
        const [code, bin] = k.split('|');
        const binId = bin || null;
        const delta = (newByStock.get(k) ?? 0) - (held.byStock.get(k) ?? 0);
        if (Math.abs(delta) <= EPS) continue;
        const inv = invByCode.get(code);
        if (!inv) throw new BadRequestException(`${code} has no stock in ${pk.warehouse?.name ?? 'this warehouse'}`);
        if (delta > 0) {
          const bs = inv.binStocks.find((b) => b.binId === binId);
          const avail = bs?.availQty ?? 0;
          if (delta > avail + EPS) {
            const binLabel = binId ? (await tx.bin.findUnique({ where: { id: binId }, select: { binLabel: true } }))?.binLabel : null;
            throw new BadRequestException(
              `${code}: not enough stock in bin ${binLabel ?? '—'} (needs ${delta} more, ${avail} available)`,
            );
          }
        }
        stockDelta.push({ inventoryId: inv.id, binId, qty: delta });
      }

      // --- write ------------------------------------------------------------
      const keep = new Set(dto.items.map((r) => r.id).filter((x): x is string => !!x));
      const removed = pk.items.filter((it) => !keep.has(it.id));
      if (removed.length) await tx.pickingItem.deleteMany({ where: { id: { in: removed.map((it) => it.id) } } });

      // Only what changed is written: a picking of hundreds of lines with a few
      // edits costs a few queries, not one per line.
      let updated = 0;
      const created: Prisma.PickingItemCreateManyInput[] = [];
      for (const row of dto.items) {
        const line = lineById.get(row.sourceItemId)!;
        const old = row.id ? oldById.get(row.id) : undefined;
        if (
          old &&
          (old.salesOrderItemId ?? old.transferOrderItemId) === line.id &&
          Math.abs(old.requestQty - row.requestQty) <= EPS &&
          old.binId === row.binId &&
          old.pickerId === row.pickerId
        ) {
          continue;
        }
        const data = {
          salesOrderItemId: isTransfer ? null : line.id,
          transferOrderItemId: isTransfer ? line.id : null,
          materialId: line.materialId,
          materialCode: line.materialCode,
          materialName: line.materialName,
          requestQty: row.requestQty,
          remainingQty: row.requestQty,
          binId: row.binId,
          pickerId: row.pickerId,
        };
        if (row.id) {
          await tx.pickingItem.update({ where: { id: row.id }, data });
          updated++;
        } else {
          created.push({ ...data, pickingId: pk.id, status: 'Open' });
        }
      }
      if (created.length) await tx.pickingItem.createMany({ data: created });

      for (const [lineId, delta] of sourceDelta) {
        const data = { remainingQty: { decrement: delta } };
        if (isTransfer) await tx.transferOrderItem.update({ where: { id: lineId }, data });
        else await tx.salesOrderItem.update({ where: { id: lineId }, data });
      }

      for (const s of stockDelta) {
        await this.inventory.adjustBinStock(
          s.inventoryId,
          s.binId,
          { avail: -s.qty, reserved: s.qty },
          {
            module: 'picking',
            id: pk.id,
            number: pk.pickingCode,
            actorId: scope.userId,
            note: s.qty > 0 ? 'Picking edited — more reserved' : 'Picking edited — reservation returned to available',
          },
          tx,
        );
      }

      await tx.picking.update({ where: { id: pk.id }, data: { updatedById: scope.userId ?? null } });
      return { code: pk.pickingCode, lines: dto.items.length, updated, added: created.length, removed: removed.length };
    }, EDIT_TX_OPTIONS);

    this.logger.log(
      `Picking ${result.code} edited: ${result.lines} line(s) — ${result.updated} changed, ${result.added} added, ${result.removed} removed`,
    );
  }
}
