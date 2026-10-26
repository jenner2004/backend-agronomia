import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import {
  AgronomiaController,
  CursosController,
  InsumosController,
  LotesController,
  PlanificacionesController,
  RecomendacionesController,
  ReportesController,
} from './agronomia.controller';
import { AgronomiaService } from './agronomia.service';
import { LotesService } from './lotes.service';
import { PlanificacionesService } from './planificaciones.service';
import { InsumosService } from './insumos.service';
import { CursosService } from './cursos.service';
import { RecomendacionesService } from './recomendaciones.service';
import { ReportesService } from './reportes.service';

/**
 * Gestión agronómica (tesis de García): lotes, calendario de actividades,
 * insumos, cursos, recomendaciones, reportes y panel de decisiones rápidas.
 * Las tablas las crea sql/gestion_agronomica.sql.
 */
@Module({
  imports: [AuthModule],
  controllers: [
    AgronomiaController,
    LotesController,
    PlanificacionesController,
    InsumosController,
    CursosController,
    RecomendacionesController,
    ReportesController,
  ],
  providers: [
    AgronomiaService,
    LotesService,
    PlanificacionesService,
    InsumosService,
    CursosService,
    RecomendacionesService,
    ReportesService,
  ],
})
export class AgronomiaModule {}
