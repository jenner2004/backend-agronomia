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
  TerrenosController,
  PlantasController,
  ResultadosController,
  EvidenciasController,
  TiposTareaController,
  SensoresController,
  SeguimientoController,
} from './agronomia.controller';
import { AgronomiaService } from './agronomia.service';
import { LotesService } from './lotes.service';
import { PlanificacionesService } from './planificaciones.service';
import { InsumosService } from './insumos.service';
import { CursosService } from './cursos.service';
import { RecomendacionesService } from './recomendaciones.service';
import { ReportesService } from './reportes.service';
import { TerrenosService } from './terrenos.service';
import { ResultadosService } from './resultados.service';
import { SanidadService } from './sanidad.service';
import { CondicionesService } from './condiciones.service';
import { EvidenciasService } from './evidencias.service';
import { ConfiguracionService } from './configuracion.service';

/**
 * Gestión agronómica (tesis de García): lotes, calendario de actividades,
 * terrenos, insumos, cursos, recomendaciones, reportes y panel de decisiones rápidas.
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
    TerrenosController,
    PlantasController,
    ResultadosController,
    EvidenciasController,
    TiposTareaController,
    SensoresController,
    SeguimientoController,
  ],
  providers: [
    AgronomiaService,
    LotesService,
    PlanificacionesService,
    InsumosService,
    CursosService,
    RecomendacionesService,
    ReportesService,
    TerrenosService,
    ResultadosService,
    SanidadService,
    CondicionesService,
    EvidenciasService,
    ConfiguracionService,
  ],
})
export class AgronomiaModule {}
