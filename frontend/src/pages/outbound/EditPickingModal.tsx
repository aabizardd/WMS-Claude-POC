import { useEffect, useMemo, useRef, useState } from 'react';
import api from '../../lib/api';
import SearchableSelect from '../../components/SearchableSelect';
import TablePager from '../../components/TablePager';
import { useToast } from '../../context/ToastContext';
import { apiError } from '../inbound/transfer/transferInbound';

interface EditableBin {
  bin_id: string | null;
  bin_label: string | null;
  avail_qty: number;
}

/** One line of the picking's SO / TO, with the most this picking may hold of it. */
interface SourceLine {
  id: string;
  line_number: number;
  item_name: string | null;
  material_code: string | null;
  material_name: string | null;
  uom: string | null;
  quantity: number;
  remaining_qty: number;
  in_picking: number;
  max_qty: number;
  available_bins: EditableBin[];
}

interface EditableItem {
  id: string;
  source_item_id: string | null;
  bin_id: string | null;
  request_qty: number;
  picker_id: number | null;
  picker_name: string | null;
}

interface Editable {
  id: string;
  picking_id: string;
  source_type: 'SALES_ORDER' | 'TRANSFER_ORDER';
  source_number: string | null;
  outbound_id: string | null;
  erp_doc_id: string | null;
  customer: string | null;
  warehouse: { id: string; name: string } | null;
  doc_status: string | null;
  can_edit: boolean;
  edit_block: string | null;
  can_add: boolean;
  lines: SourceLine[];
  items: EditableItem[];
}

/** A row of the form; `id` is set on a line the picking already has. */
interface Row {
  key: string;
  id?: string;
  sourceItemId: string;
  binId: string;
  qty: number;
  pickerId: string;
}

type Tab = 'all' | 'changed' | 'new' | 'errors';

const EPS = 1e-9;
const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 4 });
let seq = 0;
const newKey = () => `new-${++seq}`;

const lineLabel = (l: SourceLine) => l.material_code ?? l.item_name ?? `Line ${l.line_number}`;

const toRow = (it: EditableItem): Row => ({
  key: it.id,
  id: it.id,
  sourceItemId: it.source_item_id ?? '',
  binId: it.bin_id ?? '',
  qty: it.request_qty,
  pickerId: it.picker_id != null ? String(it.picker_id) : '',
});

/**
 * Edit Picking List — the Generate Picking List modal, for an Open picking:
 * the document's header, then the Material List with Bin, Quantity, UoM and
 * Picker per line, a picker for all lines, Add Material / Add All Items and
 * remove. Built for pickings of hundreds of lines: search, All / Changed /
 * New / Errors tabs, bulk actions on ticked rows, every row's error listed,
 * and 50 rows per page. Materials come only from the picking's own SO / TO,
 * and one document line is never picked beyond what it allows (already in
 * this picking + still remaining on the document). The server checks it again.
 */
export default function EditPickingModal({
  pickingId,
  open,
  onClose,
  onSaved,
}: {
  pickingId: string;
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [data, setData] = useState<Editable | null>(null);
  const [pickers, setPickers] = useState<{ id: number; name: string }[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [pickerForAll, setPickerForAll] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  // Row errors are listed once Save has been tried (not while a row is still being filled in).
  const [attempted, setAttempted] = useState(false);
  const [search, setSearch] = useState('');
  const [tab, setTab] = useState<Tab>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkPicker, setBulkPicker] = useState('');
  const topRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setError('');
    setInfo('');
    setAttempted(false);
    setPickerForAll('');
    setSearch('');
    setTab('all');
    setPage(1);
    setSelected(new Set());
    setBulkPicker('');
    setData(null);
    api
      .get<Editable>(`/picking/${pickingId}/editable`)
      .then(async (r) => {
        const pk = await api
          .get<{ id: number; name: string }[]>('/users/pickers', { params: { warehouseId: r.data.warehouse?.id } })
          .catch(() => ({ data: [] as { id: number; name: string }[] }));
        if (!alive) return;
        setData(r.data);
        setPickers(pk.data);
        setRows(r.data.items.map(toRow));
      })
      .catch((err) => alive && setError(apiError(err, 'Failed to load the picking.')))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [open, pickingId]);

  // Close on Escape, like the other dialogs.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !saving && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, saving, onClose]);

  const lineById = useMemo(() => new Map((data?.lines ?? []).map((l) => [l.id, l])), [data]);
  const before = useMemo(() => new Map((data?.lines ?? []).map((l) => [l.id, l.in_picking])), [data]);
  const original = useMemo(() => new Map((data?.items ?? []).map((it) => [it.id, toRow(it)])), [data]);

  /** Qty of each document line across the rows. */
  const totals = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows) if (r.sourceItemId) m.set(r.sourceItemId, (m.get(r.sourceItemId) ?? 0) + (Number(r.qty) || 0));
    return m;
  }, [rows]);

  // The warehouse's pickers, plus whoever a line already has.
  const pickerOptions = useMemo(() => {
    const opts = pickers.map((p) => ({ value: String(p.id), label: p.name }));
    for (const it of data?.items ?? []) {
      if (it.picker_id != null && !opts.some((o) => o.value === String(it.picker_id))) {
        opts.push({ value: String(it.picker_id), label: it.picker_name ?? `User ${it.picker_id}` });
      }
    }
    return opts;
  }, [pickers, data]);
  const pickerName = (id: string) => pickerOptions.find((o) => o.value === id)?.label ?? '-';

  /** Qty a document line can still take beyond the other rows (or all rows). */
  const leftFor = (lineId: string, row?: Row) => {
    const line = lineById.get(lineId);
    if (!line) return 0;
    const own = row && row.sourceItemId === lineId ? Number(row.qty) || 0 : 0;
    return Math.max(0, line.max_qty - ((totals.get(lineId) ?? 0) - own));
  };

  /** Document lines with qty left and no row yet (Add Material / Add All Items). */
  const missing = (data?.lines ?? []).filter(
    (l) => l.material_code && leftFor(l.id) > EPS && !rows.some((r) => r.sourceItemId === l.id),
  );
  /** Add Material offers only materials not in the picking yet; one without stock says so. */
  const lineOptions = missing.map((l) => ({
    value: l.id,
    label: `${lineLabel(l)} · ${l.material_name ?? l.item_name ?? ''} ${
      l.available_bins.length ? `(max ${fmt(leftFor(l.id))})` : '— no stock in any bin'
    }`,
  }));
  const canAdd = !!data?.can_edit && !!data?.can_add;
  const hasEmptyRow = rows.some((r) => !r.sourceItemId);

  /** The bin's stock (this picking's own reservation already counted back in). */
  function binAvail(line: SourceLine | undefined, binId: string) {
    return line?.available_bins.find((b) => b.bin_id === binId)?.avail_qty ?? null;
  }
  const binLabel = (line: SourceLine | undefined, binId: string) =>
    line?.available_bins.find((b) => b.bin_id === binId)?.bin_label ?? (binId ? 'another bin' : '-');

  const noStockMsg = (line: SourceLine) =>
    `${lineLabel(line)} has no available qty in any bin of ${data?.warehouse?.name ?? 'this warehouse'} — it cannot be picked. Choose another material.`;

  /** Every row's problems (same checks as the server), keyed by row. */
  const rowErrors = useMemo(() => {
    const errs = new Map<string, string[]>();
    const add = (key: string, msg: string) => errs.set(key, [...(errs.get(key) ?? []), msg]);
    const seenBin = new Set<string>();
    const perBin = new Map<string, { qty: number; avail: number; keys: string[] }>();
    for (const r of rows) {
      const line = lineById.get(r.sourceItemId);
      if (!line) {
        add(r.key, 'Choose a material from the document, or remove the row.');
        continue;
      }
      if (line.available_bins.length === 0) {
        add(r.key, 'No available qty in any bin — remove the row.');
        continue;
      }
      if (!r.binId) add(r.key, 'Bin is required.');
      if (!(Number(r.qty) > 0)) add(r.key, 'Quantity must be greater than 0.');
      if (!r.pickerId) add(r.key, 'Picker is required.');
      if (r.binId) {
        const k = `${r.sourceItemId}|${r.binId}`;
        if (seenBin.has(k)) add(r.key, 'The same bin is chosen twice for this material.');
        else seenBin.add(k);
        const sk = `${line.material_code}|${r.binId}`;
        const avail = line.available_bins.find((b) => b.bin_id === r.binId)?.avail_qty ?? 0;
        const e = perBin.get(sk) ?? { qty: 0, avail, keys: [] };
        e.qty += Number(r.qty) || 0;
        e.keys.push(r.key);
        perBin.set(sk, e);
      }
    }
    for (const e of perBin.values()) {
      if (e.qty > e.avail + EPS) {
        for (const k of e.keys) add(k, `Quantity (${fmt(e.qty)}) exceeds available stock (${fmt(e.avail)}) in the bin.`);
      }
    }
    for (const [id, total] of totals) {
      const line = lineById.get(id);
      if (!line) continue;
      const msg =
        total > line.max_qty + EPS
          ? `Total ${fmt(total)} exceeds what the document allows (${fmt(line.max_qty)} of ${fmt(line.quantity)} requested).`
          : !data?.can_add && total > (before.get(id) ?? 0) + EPS
            ? `The document is "${data?.doc_status ?? '—'}" — quantities can only be lowered.`
            : null;
      if (msg) for (const r of rows) if (r.sourceItemId === id) add(r.key, msg);
    }
    return errs;
  }, [rows, lineById, totals, data, before]);

  const isChanged = (r: Row) => {
    const o = r.id ? original.get(r.id) : undefined;
    return (
      !!o &&
      (o.sourceItemId !== r.sourceItemId ||
        o.binId !== r.binId ||
        Math.abs(o.qty - (Number(r.qty) || 0)) > EPS ||
        o.pickerId !== r.pickerId)
    );
  };
  const removedRows = (data?.items ?? []).filter((it) => !rows.some((r) => r.id === it.id));

  // Row numbers stay those of the full list, whatever the tab, search or page.
  const numbered = rows.map((r, i) => ({ r, no: i + 1 }));
  const counts: Record<Tab, number> = {
    all: rows.length,
    changed: rows.filter(isChanged).length,
    new: rows.filter((r) => !r.id).length,
    errors: rows.filter((r) => rowErrors.has(r.key)).length,
  };
  const q = search.trim().toLowerCase();
  const filtered = numbered.filter(({ r }) => {
    if (tab === 'changed' && !isChanged(r)) return false;
    if (tab === 'new' && r.id) return false;
    if (tab === 'errors' && !rowErrors.has(r.key)) return false;
    if (!q) return true;
    const line = lineById.get(r.sourceItemId);
    return `${line?.material_code ?? ''} ${line?.material_name ?? ''} ${line?.item_name ?? ''}`.toLowerCase().includes(q);
  });
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const curPage = Math.min(page, pages);
  const paged = filtered.slice((curPage - 1) * pageSize, curPage * pageSize);
  const filteredKeys = filtered.map(({ r }) => r.key);
  const allFilteredTicked = filteredKeys.length > 0 && filteredKeys.every((k) => selected.has(k));
  const someFilteredTicked = filteredKeys.some((k) => selected.has(k));

  function goTab(t: Tab) {
    setTab(t);
    setPage(1);
  }

  function patch(key: string, p: Partial<Row>) {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)));
  }

  /** First unused bin with stock and as much as the line still allows there. */
  function fill(line: SourceLine, rowsNow: Row[], exceptKey?: string): Pick<Row, 'binId' | 'qty'> {
    const mine = rowsNow.filter((r) => r.sourceItemId === line.id && r.key !== exceptKey);
    const used = new Set(mine.map((r) => r.binId));
    const bin = line.available_bins.find((b) => !used.has(b.bin_id ?? ''));
    const left = Math.max(0, line.max_qty - mine.reduce((s, r) => s + (Number(r.qty) || 0), 0));
    return { binId: bin?.bin_id ?? '', qty: bin ? Math.min(left, bin.avail_qty) : left };
  }

  function chooseLine(row: Row, sourceItemId: string) {
    const line = lineById.get(sourceItemId);
    if (!line) return;
    if (rows.some((r) => r.key !== row.key && r.sourceItemId === sourceItemId)) {
      setError(`${lineLabel(line)} is already in this picking — change its row instead.`);
      return;
    }
    if (line.available_bins.length === 0) {
      setError(noStockMsg(line));
      topRef.current?.scrollIntoView({ block: 'nearest' });
      return;
    }
    setError('');
    patch(row.key, { sourceItemId, ...fill(line, rows, row.key) });
  }

  /** One empty row, shown on the New tab: pick the material on it. */
  function addRow() {
    setInfo('');
    const next = [...rows, { key: newKey(), sourceItemId: '', binId: '', qty: 0, pickerId: pickerForAll }];
    setRows(next);
    setSearch('');
    setTab('new');
    setPage(Math.max(1, Math.ceil(next.filter((r) => !r.id).length / pageSize)));
  }

  /** A row for every document line not in this picking yet, filled like Generate Picking. */
  function addAll() {
    let added = 0;
    const noStock: string[] = [];
    const next = [...rows];
    for (const line of data?.lines ?? []) {
      if (!line.material_code || next.some((r) => r.sourceItemId === line.id)) continue;
      const f = fill(line, next);
      if (f.qty <= EPS) continue;
      if (!f.binId) {
        noStock.push(lineLabel(line));
        continue;
      }
      next.push({ key: newKey(), sourceItemId: line.id, ...f, pickerId: pickerForAll });
      added++;
    }
    setRows(next);
    setError('');
    if (added) {
      setSearch('');
      goTab('new');
    }
    setInfo(
      added || noStock.length
        ? [
            added ? `${added} material(s) added — shown on the New tab.` : '',
            noStock.length ? `Skipped, no bin with stock: ${noStock.join(', ')}.` : '',
          ]
            .filter(Boolean)
            .join(' ')
        : `Every ${data?.source_type === 'TRANSFER_ORDER' ? 'TO' : 'SO'} material with quantity left is already in this picking.`,
    );
  }

  /** Give every line this picker; a row can still be changed after. */
  function applyPickerToAll(pickerId: string) {
    setPickerForAll(pickerId);
    setRows((rs) => rs.map((r) => ({ ...r, pickerId })));
  }

  // ---- bulk actions on the ticked rows ----
  function toggle(key: string) {
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  }
  function toggleAllFiltered() {
    setSelected((s) => {
      const n = new Set(s);
      if (allFilteredTicked) filteredKeys.forEach((k) => n.delete(k));
      else filteredKeys.forEach((k) => n.add(k));
      return n;
    });
  }
  function bulkSetPicker(pickerId: string) {
    setBulkPicker(pickerId);
    setRows((rs) => rs.map((r) => (selected.has(r.key) ? { ...r, pickerId } : r)));
    setInfo(`Picker set on ${selected.size} row(s).`);
  }
  function bulkReset() {
    const saved = rows.filter((r) => r.id && selected.has(r.key)).length;
    const newOnes = rows.filter((r) => !r.id && selected.has(r.key)).length;
    setRows((rs) => rs.map((r) => (r.id && selected.has(r.key) ? { ...original.get(r.id)! } : r)));
    setInfo(
      `${saved} row(s) reset to the saved values.${newOnes ? ` ${newOnes} new row(s) have nothing to reset — remove them instead.` : ''}`,
    );
  }
  function bulkRemove() {
    const n = selected.size;
    setRows((rs) => rs.filter((r) => !selected.has(r.key)));
    setSelected(new Set());
    setInfo(`${n} row(s) removed from this picking — use Restore removed to undo.`);
  }
  function restoreRemoved() {
    const back = removedRows.map(toRow);
    setRows((rs) => [...rs, ...back]);
    setInfo(`${back.length} removed row(s) restored.`);
  }

  async function save() {
    setAttempted(true);
    setInfo('');
    if (rows.length === 0) {
      setError('Keep at least one material — delete the picking to drop them all.');
      topRef.current?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (rowErrors.size) {
      setError('');
      setSearch('');
      goTab('errors');
      topRef.current?.scrollIntoView({ block: 'nearest' });
      return;
    }
    setError('');
    setSaving(true);
    try {
      await api.put(`/picking/${pickingId}/items`, {
        items: rows.map((r) => ({
          ...(r.id ? { id: r.id } : {}),
          sourceItemId: r.sourceItemId,
          binId: r.binId,
          requestQty: Number(r.qty),
          pickerId: Number(r.pickerId),
        })),
      });
      toast.success(`Picking ${data?.picking_id ?? ''} updated`);
      onSaved();
    } catch (err) {
      setError(apiError(err, 'Save failed'));
      topRef.current?.scrollIntoView({ block: 'nearest' });
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;

  const isTransfer = data?.source_type === 'TRANSFER_ORDER';
  const editable = !!data?.can_edit;
  const totalQty = rows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
  const blockMsg = data && !data.can_edit ? (data.edit_block ?? 'This picking cannot be edited.') : '';
  const errorRows = numbered.filter(({ r }) => rowErrors.has(r.key));
  // A half-filled new row is not flagged until Save is tried.
  const showRowErrors = (r: Row) => attempted || !!r.sourceItemId;
  const docInfo = data
    ? [
        { label: 'Picking ID', value: data.picking_id },
        { label: 'Transaction ID', value: data.source_number },
        { label: isTransfer ? 'TO ID' : 'SO ID', value: data.outbound_id },
        { label: 'ERP Doc ID', value: data.erp_doc_id },
        { label: 'Doc Type', value: isTransfer ? 'Transfer Order' : 'Sales Order' },
        { label: 'Warehouse Name', value: data.warehouse?.name },
        { label: isTransfer ? 'Destination Warehouse' : 'Customer', value: data.customer },
        { label: 'Document Status', value: data.doc_status },
      ]
    : [];
  const summary = [
    counts.changed ? `${counts.changed} changed` : '',
    counts.new ? `${counts.new} new` : '',
    removedRows.length ? `${removedRows.length} removed` : '',
  ].filter(Boolean);

  const th =
    'sticky top-0 z-10 whitespace-nowrap border-b border-neutral-200 bg-neutral-50 px-3 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-neutral-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400';
  const td = 'border-b border-neutral-100 px-3 py-3 align-top dark:border-slate-700/70';
  const readonlyBox =
    'flex h-9 items-center rounded-lg border border-neutral-200 bg-white px-3 text-sm font-medium text-neutral-800 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100';
  const was = 'mt-1 text-[11px] text-neutral-400';
  const tabs: { key: Tab; label: string; tone?: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'changed', label: 'Changed' },
    { key: 'new', label: 'New' },
    { key: 'errors', label: 'Errors', tone: 'font-semibold text-red-600' },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-slate-900/50 backdrop-blur-[2px]" onClick={() => !saving && onClose()} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-picking-title"
        className="relative z-10 flex max-h-[92vh] w-full max-w-[1240px] flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-[0_22px_60px_rgba(15,23,42,0.32)] dark:border-slate-700 dark:bg-slate-800"
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-neutral-200 px-6 py-5 dark:border-slate-700">
          <div>
            <h2 id="edit-picking-title" className="text-2xl font-semibold leading-snug text-neutral-900 dark:text-white">
              Edit Picking List
            </h2>
            <p className="mt-1 text-[13px] text-neutral-500 dark:text-slate-400">
              Change the bin, quantity and picker of each material, add or remove materials. Only materials on the{' '}
              {isTransfer ? 'Transfer Order' : 'Sales Order'} can be picked, and never more than it requests or the stock
              available in the bin.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-slate-700"
            aria-label="Close"
          >
            <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          <div ref={topRef} className="-mt-5" />
          {(error || blockMsg) && (
            <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
              <svg className="mt-0.5 h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="10" />
                <path strokeLinecap="round" d="M12 8v4M12 16h.01" />
              </svg>
              {error || blockMsg}
            </div>
          )}
          {/* Every row's problem, after Save was tried. */}
          {attempted && errorRows.length > 0 && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
              <div className="font-semibold">
                {errorRows.length} row{errorRows.length === 1 ? ' has' : 's have'} errors — fix or remove them, then Save again.
              </div>
              <ul className="mt-1.5 space-y-0.5 text-[13px]">
                {errorRows.slice(0, 5).map(({ r, no }) => {
                  const line = lineById.get(r.sourceItemId);
                  return (
                    <li key={r.key}>
                      Row {no}
                      {line ? ` (${lineLabel(line)})` : ''}: {rowErrors.get(r.key)!.join(' ')}
                    </li>
                  );
                })}
              </ul>
              {errorRows.length > 5 && tab !== 'errors' && (
                <button type="button" className="mt-1.5 text-[13px] font-semibold underline" onClick={() => goTab('errors')}>
                  Show all {errorRows.length} on the Errors tab
                </button>
              )}
            </div>
          )}
          {info && !error && (
            <div className="rounded-lg border border-[#E1E4F8] bg-[#F5F6FD] px-3 py-2.5 text-sm text-[#3F4F8C] dark:border-[#5166AE]/30 dark:bg-[#5166AE]/10 dark:text-[#c7cff0]">
              {info}
            </div>
          )}

          {docInfo.length > 0 && (
            <section className="grid grid-cols-1 gap-x-4 gap-y-3 rounded-xl border border-neutral-200 bg-neutral-50/60 p-4 sm:grid-cols-2 lg:grid-cols-4 dark:border-slate-700 dark:bg-slate-900/30">
              {docInfo.map((f) => (
                <div key={f.label}>
                  <div className="mb-1 text-xs font-medium text-neutral-600 dark:text-slate-400">{f.label}</div>
                  <div className={readonlyBox}>
                    <span className="truncate">{f.value || '-'}</span>
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* Material List */}
          <section className="overflow-hidden rounded-xl border border-neutral-200 shadow-sm dark:border-slate-700">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 bg-white px-4 py-3 dark:border-slate-700 dark:bg-slate-800">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold text-neutral-900 dark:text-white">Material List</h3>
                <span className="rounded-full bg-[#E1E4F8] px-2 py-0.5 text-xs font-semibold text-[#5166AE] dark:bg-[#5166AE]/25 dark:text-[#c7cff0]">
                  {rows.length} {rows.length === 1 ? 'material' : 'materials'}
                </span>
                <span className="text-xs text-neutral-500">
                  Total qty <span className="font-semibold text-neutral-800 dark:text-slate-100">{fmt(totalQty)}</span>
                </span>
                {summary.length > 0 && <span className="text-xs text-amber-700">· {summary.join(' · ')}</span>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {removedRows.length > 0 && (
                  <button type="button" className="btn-secondary px-3 py-1.5 text-sm" onClick={restoreRemoved} disabled={!editable}>
                    Restore removed ({removedRows.length})
                  </button>
                )}
                <button
                  type="button"
                  className="btn-secondary px-3 py-1.5 text-sm"
                  onClick={addRow}
                  disabled={!canAdd || missing.length === 0 || hasEmptyRow}
                  title={
                    data && !data.can_add
                      ? `The document is "${data.doc_status ?? '—'}": nothing can be added`
                      : missing.length === 0
                        ? 'Every material of the document with quantity left is already in this picking'
                        : hasEmptyRow
                          ? 'Choose the material of the new row first'
                          : undefined
                  }
                >
                  + Add Material
                </button>
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#5166AE] px-3 py-1.5 text-sm font-semibold text-[#5166AE] transition hover:bg-[#F5F6FD] disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#c7cff0]"
                  onClick={addAll}
                  disabled={!canAdd || missing.length === 0}
                  title={
                    missing.length === 0
                      ? 'Every material of the document is already in this picking'
                      : `Add every ${isTransfer ? 'TO' : 'SO'} material with quantity left`
                  }
                >
                  Add All Items
                </button>
              </div>
            </div>

            {/* Tabs + search */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 bg-white px-4 py-2.5 dark:border-slate-700 dark:bg-slate-800">
              <div className="flex flex-wrap gap-1" role="tablist" aria-label="Filter rows">
                {tabs.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={tab === t.key}
                    onClick={() => goTab(t.key)}
                    className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                      tab === t.key
                        ? 'bg-[#E1E4F8] text-[#3F4F8C] dark:bg-[#5166AE]/30 dark:text-[#c7cff0]'
                        : 'text-neutral-600 hover:bg-neutral-100 dark:text-slate-300 dark:hover:bg-slate-700'
                    }`}
                  >
                    {t.label}{' '}
                    <span className={`ml-0.5 text-xs ${counts[t.key] && t.tone ? t.tone : 'text-neutral-400'}`}>{counts[t.key]}</span>
                  </button>
                ))}
              </div>
              <div className="relative w-full max-w-xs">
                <svg className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
                </svg>
                <input
                  className="input pl-9 text-sm"
                  placeholder="Search PN or material name…"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                  aria-label="Search materials"
                />
              </div>
            </div>

            {/* Bulk actions on ticked rows */}
            {selected.size > 0 && editable && (
              <div className="flex flex-wrap items-center gap-3 border-b border-[#E1E4F8] bg-[#F5F6FD] px-4 py-2.5 text-sm dark:border-[#5166AE]/30 dark:bg-[#5166AE]/10">
                <span className="font-semibold text-[#3F4F8C] dark:text-[#c7cff0]">{selected.size} selected</span>
                <div className="w-56">
                  <SearchableSelect
                    value={bulkPicker}
                    onChange={bulkSetPicker}
                    options={pickerOptions}
                    placeholder="Set picker…"
                    searchPlaceholder="Search picker…"
                  />
                </div>
                <button type="button" className="btn-secondary px-3 py-1.5 text-sm" onClick={bulkReset}>
                  Reset to original
                </button>
                <button
                  type="button"
                  className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-sm font-medium text-red-600 hover:bg-red-50 dark:bg-slate-800"
                  onClick={bulkRemove}
                >
                  Remove selected
                </button>
                <button type="button" className="text-sm text-neutral-500 hover:underline" onClick={() => setSelected(new Set())}>
                  Clear selection
                </button>
              </div>
            )}

            {loading || !data ? (
              <div className="py-12 text-center text-sm text-neutral-400">{loading ? 'Loading picking data…' : null}</div>
            ) : (
              <div className="max-h-[52vh] overflow-auto">
                <table className="w-full min-w-[1140px] border-separate border-spacing-0 text-sm">
                  <thead>
                    <tr>
                      <th className={`${th} w-10`}>
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-slate-300 accent-brand-600"
                          checked={allFilteredTicked}
                          ref={(el) => {
                            if (el) el.indeterminate = someFilteredTicked && !allFilteredTicked;
                          }}
                          disabled={!editable || filteredKeys.length === 0}
                          onChange={toggleAllFiltered}
                          aria-label={`Select all ${filteredKeys.length} rows shown`}
                          title={`Select all ${filteredKeys.length} rows of this tab / search (every page)`}
                        />
                      </th>
                      <th className={`${th} w-12`}>No</th>
                      <th className={th}>Material</th>
                      <th className={`${th} text-right`} title="Most this line may hold: in this picking + remaining on the document">
                        Max Qty
                      </th>
                      <th className={`${th} w-56`}>
                        Bin <span className="text-red-500">*</span>
                      </th>
                      <th className={`${th} text-right`}>Available</th>
                      <th className={`${th} w-28`}>
                        Quantity <span className="text-red-500">*</span>
                      </th>
                      <th className={th}>UoM</th>
                      <th className={`${th} w-56`}>
                        Picker <span className="text-red-500">*</span>
                      </th>
                      <th className={`${th} w-12`} aria-label="Remove" />
                    </tr>
                  </thead>
                  <tbody>
                    {/* Picker for all items — set once, fills the Picker of every row. */}
                    <tr className="bg-[#F5F6FD] dark:bg-[#5166AE]/10">
                      <td colSpan={8} className="border-b border-[#E1E4F8] px-3 py-3 dark:border-[#5166AE]/30">
                        <div className="flex items-center gap-3">
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#E1E4F8] text-[#5166AE] dark:bg-[#5166AE]/30 dark:text-[#c7cff0]">
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                              <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                              <circle cx="9" cy="7" r="4" />
                              <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
                            </svg>
                          </span>
                          <div>
                            <div className="text-sm font-semibold text-[#3F4F8C] dark:text-[#c7cff0]">Picker for all items</div>
                            <div className="text-xs text-neutral-500">
                              Pick one here to assign it to all {rows.length} materials (every page) — any row can still be
                              changed, or tick rows to set a picker on just those.
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="border-b border-[#E1E4F8] px-3 py-3 dark:border-[#5166AE]/30">
                        <SearchableSelect
                          value={pickerForAll}
                          onChange={applyPickerToAll}
                          placeholder="Assign to all…"
                          searchPlaceholder="Search picker…"
                          options={pickerOptions}
                          disabled={!editable}
                        />
                      </td>
                      <td className="border-b border-[#E1E4F8] dark:border-[#5166AE]/30" />
                    </tr>

                    {paged.map(({ r, no }) => {
                      const line = lineById.get(r.sourceItemId);
                      const avail = binAvail(line, r.binId);
                      const n = Number(r.qty) || 0;
                      const rowMax = line ? leftFor(line.id, r) : null;
                      const errs = rowErrors.get(r.key);
                      const showErr = !!errs && showRowErrors(r);
                      const o = r.id ? original.get(r.id) : undefined;
                      const changed = isChanged(r);
                      const noBins = !!line && line.available_bins.length === 0;
                      return (
                        <tr
                          key={r.key}
                          className={`transition-colors ${
                            showErr
                              ? 'bg-red-50/40 dark:bg-red-900/10'
                              : selected.has(r.key)
                                ? 'bg-[#F5F6FD] dark:bg-[#5166AE]/10'
                                : 'bg-white hover:bg-neutral-50/80 dark:bg-slate-800 dark:hover:bg-slate-700/40'
                          }`}
                        >
                          <td className={td}>
                            <input
                              type="checkbox"
                              className="mt-1 h-4 w-4 rounded border-slate-300 accent-brand-600"
                              checked={selected.has(r.key)}
                              disabled={!editable}
                              onChange={() => toggle(r.key)}
                              aria-label={`Select row ${no}`}
                            />
                          </td>
                          <td className={`${td} pt-4 text-neutral-400`}>{no}</td>
                          <td className={td}>
                            {line ? (
                              <div className="max-w-[17rem]">
                                <div
                                  className="truncate font-medium text-neutral-900 dark:text-white"
                                  title={line.material_name ?? line.item_name ?? undefined}
                                >
                                  {line.material_name ?? line.item_name ?? '—'}
                                </div>
                                {/* PN / material code, always shown at item level. */}
                                <span
                                  className="mt-1 inline-flex max-w-full items-center truncate rounded-md bg-[#E1E4F8] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#5166AE] dark:bg-[#5166AE]/25 dark:text-[#c7cff0]"
                                  title="PN / Material Code"
                                >
                                  PN · {line.material_code ?? 'unmatched'}
                                </span>
                                {!r.id && <span className="ml-1.5 text-[11px] font-semibold text-emerald-600">New</span>}
                                {changed && <span className="ml-1.5 text-[11px] font-semibold text-amber-600">Changed</span>}
                              </div>
                            ) : (
                              // A new row: the material comes from the document only.
                              <div className="w-64">
                                <SearchableSelect
                                  value=""
                                  onChange={(v) => chooseLine(r, v)}
                                  options={lineOptions}
                                  placeholder="Select material…"
                                  searchPlaceholder="Search PN or name…"
                                />
                              </div>
                            )}
                            {showErr && (
                              <ul className="mt-1.5 max-w-[17rem] space-y-0.5 text-[11px] text-red-600">
                                {errs!.map((m) => (
                                  <li key={m}>{m}</li>
                                ))}
                              </ul>
                            )}
                          </td>
                          <td className={`${td} pt-4 text-right font-semibold tabular-nums text-neutral-800 dark:text-slate-100`}>
                            {rowMax == null ? '-' : fmt(rowMax)}
                            {line && <div className="text-[11px] font-normal text-neutral-400">of {fmt(line.quantity)} requested</div>}
                          </td>
                          <td className={td}>
                            {!line ? (
                              <span className="text-xs text-neutral-400">Select a material first</span>
                            ) : noBins ? (
                              <span className="inline-flex items-center rounded-md bg-amber-50 px-2 py-1 text-xs font-medium text-amber-700">
                                No bin with stock
                              </span>
                            ) : (
                              <SearchableSelect
                                value={r.binId}
                                onChange={(v) => {
                                  // Re-fit the qty to the new bin's stock.
                                  const a = binAvail(line, v);
                                  patch(r.key, { binId: v, qty: a != null ? Math.min(leftFor(line.id, r), a) : r.qty });
                                }}
                                placeholder="Select bin…"
                                searchPlaceholder="Search bin…"
                                options={line.available_bins.map((b) => ({
                                  value: b.bin_id ?? '',
                                  label: `${b.bin_label ?? '—'} (avail ${fmt(b.avail_qty)})`,
                                }))}
                                disabled={!editable}
                              />
                            )}
                            {o && o.binId !== r.binId && <div className={was}>was {binLabel(line, o.binId)}</div>}
                          </td>
                          <td className={`${td} pt-4 text-right tabular-nums text-neutral-600 dark:text-slate-300`}>
                            {avail == null ? '-' : fmt(avail)}
                          </td>
                          <td className={td}>
                            <input
                              type="number"
                              step="any"
                              min={0}
                              max={rowMax != null ? Math.min(rowMax, avail ?? rowMax) : undefined}
                              aria-invalid={showErr}
                              aria-label={`Quantity of row ${no}`}
                              className={`input w-full text-right text-sm tabular-nums ${
                                showErr ? 'border-red-400 focus:border-red-500 focus:ring-red-500/30' : ''
                              }`}
                              value={r.qty}
                              disabled={!editable || !line}
                              onChange={(e) => patch(r.key, { qty: Number(e.target.value) })}
                            />
                            {o && Math.abs(o.qty - n) > EPS && <div className={`${was} text-right`}>was {fmt(o.qty)}</div>}
                          </td>
                          <td className={`${td} pt-4 text-neutral-600 dark:text-slate-300`}>{line?.uom ?? '-'}</td>
                          <td className={td}>
                            <SearchableSelect
                              value={r.pickerId}
                              onChange={(v) => patch(r.key, { pickerId: v })}
                              placeholder="Select picker…"
                              searchPlaceholder="Search picker…"
                              options={pickerOptions}
                              disabled={!editable}
                            />
                            {o && o.pickerId !== r.pickerId && <div className={was}>was {pickerName(o.pickerId)}</div>}
                          </td>
                          <td className={td}>
                            <button
                              type="button"
                              className="rounded-lg p-1.5 text-neutral-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                              onClick={() => {
                                setRows((rs) => rs.filter((x) => x.key !== r.key));
                                setSelected((s) => {
                                  const nx = new Set(s);
                                  nx.delete(r.key);
                                  return nx;
                                });
                              }}
                              disabled={!editable}
                              aria-label={`Remove row ${no}`}
                              title="Remove from this picking"
                            >
                              <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 002 2h8a2 2 0 002-2l1-12M9 7V4h6v3" />
                              </svg>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {paged.length === 0 && (
                      <tr>
                        <td colSpan={10} className="px-3 py-10 text-center text-sm text-neutral-400">
                          {rows.length === 0
                            ? 'No materials — use Add Material or Add All Items, or delete the picking instead.'
                            : q
                              ? 'No material matches the search.'
                              : tab === 'errors'
                                ? 'No errors.'
                                : `No ${tab} rows.`}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
            {data && filtered.length > 0 && (
              <TablePager
                page={curPage}
                pageSize={pageSize}
                total={filtered.length}
                pageSizes={[25, 50, 100]}
                onPage={setPage}
                onPageSize={(sz) => {
                  setPageSize(sz);
                  setPage(1);
                }}
              />
            )}
          </section>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-neutral-200 bg-neutral-50/60 px-6 py-4 dark:border-slate-700 dark:bg-slate-900/40">
          <p className="text-xs text-neutral-500">
            {rows.length} material(s) · {fmt(totalQty)} qty will be reserved for picking
            {summary.length > 0 && <> · {summary.join(' · ')}</>}
          </p>
          <div className="flex gap-2">
            <button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>
              Cancel
            </button>
            <button
              type="button"
              className="inline-flex items-center gap-2 rounded-lg bg-[#5166AE] px-5 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-[#43579a] disabled:cursor-not-allowed disabled:opacity-50"
              onClick={save}
              disabled={saving || loading || !editable}
            >
              {saving ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
