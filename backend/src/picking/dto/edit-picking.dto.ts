import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsInt, IsNumber, IsOptional, IsString, Min, ValidateNested } from 'class-validator';

/** Generate Picking has no cap; this only stops a runaway request. */
export const EDIT_PICKING_MAX_LINES = 5000;

/**
 * One line of an Open picking after the edit. `id` keeps an existing line
 * (updated in place); without it the line is new. Lines left out are removed.
 */
export class EditPickingItemDto {
  @IsOptional()
  @IsString()
  id?: string;

  /** The SO / TO line it picks — must belong to the picking's own document. */
  @IsString()
  sourceItemId!: string;

  @IsNumber()
  @Min(0.0001)
  requestQty!: number;

  @IsString()
  binId!: string;

  @IsInt()
  pickerId!: number;
}

export class EditPickingDto {
  @IsArray()
  @ArrayNotEmpty({ message: 'Keep at least one material — delete the picking to drop them all' })
  @ArrayMaxSize(EDIT_PICKING_MAX_LINES)
  @ValidateNested({ each: true })
  @Type(() => EditPickingItemDto)
  items!: EditPickingItemDto[];
}
