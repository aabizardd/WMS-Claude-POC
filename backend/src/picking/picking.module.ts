import { Module } from '@nestjs/common';
import { PickingService } from './picking.service';
import { PickingController } from './picking.controller';
import { PickingEditService } from './picking-edit.service';
import { InventoryModule } from '../inventory/inventory.module';

@Module({
  imports: [InventoryModule],
  controllers: [PickingController],
  providers: [PickingService, PickingEditService],
})
export class PickingModule {}
