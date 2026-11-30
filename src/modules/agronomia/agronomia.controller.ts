import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  DefaultValuePipe,
  Get,
  HttpCode,
  Param,
  ParseBoolPipe,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { SesionGuard } from '../auth/guards/sesion.guard';
import { PermisosGuard, RequierePermisos } from '../auth/guards/permisos.guard';
import type { RequestConUsuario } from './comun';
import {
  ActualizarCursoDto,
  ActualizarInsumoDto,
  ActualizarLoteDto,
  ActualizarPlanificacionDto,
  ActualizarPlantaDto,
  AsignarEstudiantesDto,
  BusquedaDto,
  ConsumoInsumoDto,
  CrearCursoDto,
  CrearInsumoDto,
  CrearLoteDto,
  CrearPlanificacionDto,
  CrearTerrenoDto,
  DescartarSugerenciaDto,
  DiasReinspeccionDto,
  EstadoTareaDto,
  EstudiantesCursoDto,
  FiltroAfectacionesDto,
  FiltroEvidenciasDto,
  FiltroHistorialDto,
  FiltroSeguimientoDto,
  FiltroPanelDto,
  FiltroReporteDto,
  FiltroResultadosDto,
  MovimientoInsumoDto,
  OcultarEvidenciaDto,
  RangoFechasDto,
  RecomendacionDto,
  RepartirTerrenoDto,
  RetirarDto,
  SubirEvidenciaDto,
  TipoTareaDto,
  ValidacionRegistroDto,
} from './dto/agronomia.dto';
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

const enteroOpcional = new ParseIntPipe({ optional: true });

/** Panel de inicio, catálogos y las tareas del propio usuario. */
@UseGuards(SesionGuard, PermisosGuard)
@Controller('agronomia')
export class AgronomiaController {
  constructor(
    private readonly servicio: AgronomiaService,
    private readonly configuracion: ConfiguracionService,
  ) {}

  @RequierePermisos('AGRO_DASHBOARD')
  @Get('panel')
  panel(@Req() req: RequestConUsuario, @Query() filtro: FiltroPanelDto) {
    return this.servicio.panel(req.user, filtro);
  }

  // Cualquier usuario con sesión: cada sección sale solo si tiene el permiso de verla.
  @Get('buscar')
  buscar(@Req() req: RequestConUsuario, @Query() dto: BusquedaDto) {
    return this.configuracion.buscar(req.user, dto.q);
  }

  @RequierePermisos('AGRO_ACTIVIDADES', 'AGRO_LOTES', 'AGRO_RECOMENDACIONES', 'AGRO_CURSOS')
  @Get('catalogos')
  catalogos(@Req() req: RequestConUsuario) {
    return this.servicio.catalogos(req.user);
  }

  @RequierePermisos('AGRO_ACTIVIDADES', 'AGRO_CURSOS')
  @Get('estudiantes')
  estudiantes(
    @Query('busqueda') busqueda?: string,
    @Query('carrera_id', enteroOpcional) carreraId?: number,
    @Query('curso_id', enteroOpcional) cursoId?: number,
  ) {
    return this.servicio.estudiantes(busqueda, carreraId, cursoId);
  }

  // Cualquier usuario con sesión: las apps de Producción y Sanidad arman con esto
  // el formulario de registro (app que registra cada tipo y campos con su etiqueta).
  @Get('tipos-tarea')
  tiposTarea() {
    return this.servicio.tiposTarea();
  }

  // Cualquier usuario con sesión: cada uno ve y actualiza sus propias tareas.
  @Get('mis-tareas')
  misTareas(@Req() req: RequestConUsuario) {
    return this.servicio.misTareas(req.user);
  }

  // Su estudiante o quien gestiona actividades (las apps la comprueban antes de registrarla).
  @Get('tareas/:id')
  tarea(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number) {
    return this.servicio.tarea(req.user, id);
  }

  @Patch('tareas/:id/estado')
  estadoTarea(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: EstadoTareaDto) {
    return this.servicio.cambiarEstado(req.user, id, dto.estado, dto.fecha_finalizacion);
  }

  @Post('tareas/:id/insumos')
  consumo(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: ConsumoInsumoDto) {
    return this.servicio.registrarConsumo(req.user, id, dto);
  }
}

@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_LOTES')
@Controller('agronomia/lotes')
export class LotesController {
  constructor(
    private readonly servicio: LotesService,
    private readonly condiciones: CondicionesService,
  ) {}

  @RequierePermisos('AGRO_LOTES', 'AGRO_CONSULTAR')
  @Get()
  listar() {
    return this.servicio.listar();
  }

  @RequierePermisos('AGRO_LOTES', 'AGRO_CONSULTAR')
  @Get(':id')
  detalle(@Param('id', ParseIntPipe) id: number) {
    return this.servicio.detalle(id);
  }

  /**
   * Temperatura y humedad del suelo del lote (sensores de Monitoreo ambiental,
   * solo lectura): última lectura de cada sensor y resumen diario de `dias` días (1 a 31, def. 7).
   */
  @RequierePermisos('AGRO_LOTES', 'AGRO_CONSULTAR')
  @Get(':id/condiciones')
  condicionesLote(
    @Param('id', ParseIntPipe) id: number,
    @Query('dias', new DefaultValuePipe(7), ParseIntPipe) dias: number,
  ) {
    return this.condiciones.lote(id, Math.min(Math.max(dias, 1), 31));
  }

  // El calendario y las apps de Producción y Sanidad también necesitan las plantas del lote.
  @RequierePermisos('AGRO_LOTES', 'AGRO_ACTIVIDADES', 'AGRO_CONSULTAR')
  @Get(':id/plantas')
  plantas(@Param('id', ParseIntPipe) id: number) {
    return this.servicio.plantas(id);
  }

  @Post()
  crear(@Req() req: RequestConUsuario, @Body() dto: CrearLoteDto) {
    return this.servicio.crear(req.user, dto);
  }

  @Put(':id')
  actualizar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: ActualizarLoteDto) {
    return this.servicio.actualizar(req.user, id, dto);
  }
}

@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_LOTES')
@Controller('agronomia/terrenos')
export class TerrenosController {
  constructor(private readonly servicio: TerrenosService) {}

  /** ?retirados=true incluye los terrenos retirados. */
  @RequierePermisos('AGRO_LOTES', 'AGRO_CONSULTAR')
  @Get()
  listar(@Query('retirados', new DefaultValuePipe(false), ParseBoolPipe) retirados: boolean) {
    return this.servicio.listar(retirados);
  }

  /** Código que se propone para un terreno nuevo (se puede cambiar). */
  @Get('siguiente-codigo')
  siguienteCodigo() {
    return this.servicio.siguienteCodigo();
  }

  @RequierePermisos('AGRO_LOTES', 'AGRO_CONSULTAR')
  @Get(':id')
  obtener(@Param('id', ParseIntPipe) id: number) {
    return this.servicio.obtener(id);
  }

  @Post()
  crear(@Req() req: RequestConUsuario, @Body() dto: CrearTerrenoDto) {
    return this.servicio.crear(req.user, dto);
  }

  @Put(':id')
  actualizar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: CrearTerrenoDto) {
    return this.servicio.actualizar(req.user, id, dto);
  }

  @Post(':id/repartir')
  repartir(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: RepartirTerrenoDto) {
    return this.servicio.repartir(req.user, id, dto);
  }

  @Patch(':id/retirar')
  retirar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: RetirarDto) {
    return this.servicio.retirar(req.user, id, dto.motivo);
  }

  @Delete(':id')
  eliminar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number) {
    return this.servicio.eliminar(req.user, id);
  }
}

@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_LOTES')
@Controller('agronomia/plantas')
export class PlantasController {
  constructor(private readonly servicio: LotesService) {}

  @Patch(':id')
  actualizar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: ActualizarPlantaDto) {
    return this.servicio.actualizarPlanta(req.user, id, dto);
  }
}

@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_ACTIVIDADES')
@Controller('agronomia/planificaciones')
export class PlanificacionesController {
  constructor(private readonly servicio: PlanificacionesService) {}

  @Get()
  listar(@Query() rango: RangoFechasDto) {
    return this.servicio.listar(rango.desde, rango.hasta, rango.lote_id);
  }

  @Get('sugerencias')
  sugerencias(@Query() rango: RangoFechasDto) {
    return this.servicio.sugerencias(rango.desde, rango.hasta, rango.lote_id);
  }

  @Post('sugerencias/descartar')
  descartar(@Req() req: RequestConUsuario, @Body() dto: DescartarSugerenciaDto) {
    return this.servicio.descartar(req.user, dto);
  }

  @Get(':id')
  obtener(@Param('id', ParseIntPipe) id: number) {
    return this.servicio.obtener(id);
  }

  @Post()
  crear(@Req() req: RequestConUsuario, @Body() dto: CrearPlanificacionDto) {
    return this.servicio.crear(req.user, dto);
  }

  @Put(':id')
  actualizar(
    @Req() req: RequestConUsuario,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ActualizarPlanificacionDto,
  ) {
    return this.servicio.actualizar(req.user, id, dto);
  }

  @Put(':id/asignaciones')
  asignar(
    @Req() req: RequestConUsuario,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AsignarEstudiantesDto,
  ) {
    return this.servicio.asignar(req.user, id, dto);
  }

  /** ?serie=true cancela también las siguientes actividades de la misma repetición. */
  @Patch(':id/cancelar')
  cancelar(
    @Req() req: RequestConUsuario,
    @Param('id', ParseIntPipe) id: number,
    @Query('serie', new DefaultValuePipe(false), ParseBoolPipe) serie: boolean,
  ) {
    return this.servicio.cancelar(req.user, id, serie);
  }
}

/** Resultados que devuelven los estudiantes: verlos con etiquetas, validarlos o anularlos. */
@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_ACTIVIDADES')
@Controller('agronomia')
export class ResultadosController {
  constructor(
    private readonly servicio: ResultadosService,
    private readonly sanidad: SanidadService,
  ) {}

  @Get('resultados')
  listar(@Query() filtro: FiltroResultadosDto) {
    return this.servicio.listar(filtro);
  }

  @Get('resultados/por-revisar')
  porRevisar() {
    return this.servicio.porRevisar();
  }

  /** Afectaciones que registró Sanidad (solo lectura; vacío si su tabla aún no existe). */
  @RequierePermisos('AGRO_ACTIVIDADES', 'AGRO_LOTES', 'AGRO_CONSULTAR')
  @Get('afectaciones')
  afectaciones(@Query() filtro: FiltroAfectacionesDto) {
    return this.sanidad.afectaciones(filtro);
  }

  @Patch('registros/:id/validacion')
  validar(
    @Req() req: RequestConUsuario,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ValidacionRegistroDto,
  ) {
    return this.servicio.validar(req.user, id, dto);
  }

  /** Valida o anula de una vez los registros por revisar de una tarea (uno por planta). */
  @Patch('tareas/:id/registros/validacion')
  validarTarea(
    @Req() req: RequestConUsuario,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ValidacionRegistroDto,
  ) {
    return this.servicio.validarTarea(req.user, id, dto);
  }
}

@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_INSUMOS')
@Controller('agronomia/insumos')
export class InsumosController {
  constructor(private readonly servicio: InsumosService) {}

  @RequierePermisos('AGRO_INSUMOS', 'AGRO_CONSULTAR')
  @Get()
  listar() {
    return this.servicio.listar();
  }

  @Post()
  crear(@Req() req: RequestConUsuario, @Body() dto: CrearInsumoDto) {
    return this.servicio.crear(req.user, dto);
  }

  @Put(':id')
  actualizar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: ActualizarInsumoDto) {
    return this.servicio.actualizar(req.user, id, dto);
  }

  @Get(':id/movimientos')
  movimientos(@Param('id', ParseIntPipe) id: number) {
    return this.servicio.movimientos(id);
  }

  @Post(':id/movimientos')
  movimiento(
    @Req() req: RequestConUsuario,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: MovimientoInsumoDto,
  ) {
    return this.servicio.movimiento(req.user, id, dto);
  }
}

@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_CURSOS')
@Controller('agronomia/cursos')
export class CursosController {
  constructor(private readonly servicio: CursosService) {}

  @Get()
  listar(@Req() req: RequestConUsuario) {
    return this.servicio.listar(req.user);
  }

  @Get('carreras')
  carreras() {
    return this.servicio.carreras();
  }

  @Post()
  crear(@Req() req: RequestConUsuario, @Body() dto: CrearCursoDto) {
    return this.servicio.crear(req.user, dto);
  }

  @Put(':id')
  actualizar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: ActualizarCursoDto) {
    return this.servicio.actualizar(req.user, id, dto);
  }

  @Get(':id/estudiantes')
  estudiantes(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number) {
    return this.servicio.estudiantes(req.user, id);
  }

  @Put(':id/estudiantes')
  inscribir(
    @Req() req: RequestConUsuario,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: EstudiantesCursoDto,
  ) {
    return this.servicio.inscribir(req.user, id, dto.estudiantes);
  }
}

/** Seguimiento de las tareas asignadas (cómo va cada estudiante). */
@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_ACTIVIDADES')
@Controller('agronomia/seguimiento')
export class SeguimientoController {
  constructor(private readonly servicio: ReportesService) {}

  @Get()
  listar(@Req() req: RequestConUsuario, @Query() filtro: FiltroSeguimientoDto) {
    return this.servicio.seguimiento(req.user, filtro);
  }
}

@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_REPORTES')
@Controller('agronomia/reportes')
export class ReportesController {
  constructor(private readonly servicio: ReportesService) {}

  @Get('cumplimiento')
  cumplimiento(@Req() req: RequestConUsuario, @Query() filtro: FiltroReporteDto) {
    return this.servicio.cumplimiento(req.user, filtro);
  }

  @Get('insumos')
  insumos(@Req() req: RequestConUsuario, @Query() filtro: FiltroReporteDto) {
    return this.servicio.insumos(req.user, filtro);
  }

  @Get('historial')
  historial(@Req() req: RequestConUsuario, @Query() filtro: FiltroHistorialDto) {
    return this.servicio.historial(req.user, filtro);
  }

  @Get('lote')
  lote(@Req() req: RequestConUsuario, @Query() filtro: FiltroReporteDto) {
    return this.servicio.lote(req.user, filtro);
  }

  @Get('estudiantes')
  estudiantes(@Req() req: RequestConUsuario, @Query() filtro: FiltroReporteDto) {
    return this.servicio.estudiantes(req.user, filtro);
  }

  @Get('recomendaciones')
  recomendaciones(@Req() req: RequestConUsuario, @Query() filtro: FiltroReporteDto) {
    return this.servicio.recomendaciones(req.user, filtro);
  }
}

@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_RECOMENDACIONES')
@Controller('agronomia/recomendaciones')
export class RecomendacionesController {
  constructor(
    private readonly servicio: RecomendacionesService,
    private readonly sanidad: SanidadService,
  ) {}

  /** Cada cuántos días se sugiere reinspeccionar una afectación de Sanidad, por severidad. */
  @Get('reinspeccion')
  diasReinspeccion() {
    return this.sanidad.diasReinspeccion();
  }

  @Put('reinspeccion')
  guardarDiasReinspeccion(@Req() req: RequestConUsuario, @Body() dto: DiasReinspeccionDto) {
    return this.sanidad.guardarDiasReinspeccion(req.user, dto.dias);
  }

  @Get()
  listar() {
    return this.servicio.listar();
  }

  @Post()
  crear(@Req() req: RequestConUsuario, @Body() dto: RecomendacionDto) {
    return this.servicio.crear(req.user, dto);
  }

  @Put(':id')
  actualizar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: RecomendacionDto) {
    return this.servicio.actualizar(req.user, id, dto);
  }
}

/**
 * Fotos de evidencia (v13). Las suben las apps de Producción y Sanidad directo
 * al ERP; el docente las ve en Resultados y puede ocultarlas con un motivo.
 */
@UseGuards(SesionGuard, PermisosGuard)
@Controller('agronomia/evidencias')
export class EvidenciasController {
  constructor(private readonly servicio: EvidenciasService) {}

  // Cualquier usuario con sesión: el servicio comprueba que la tarea o el evento sean suyos.
  @Post()
  @UseInterceptors(FileInterceptor('archivo', { limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 12 } }))
  async subir(
    @Req() req: RequestConUsuario,
    @UploadedFile() archivo: Express.Multer.File | undefined,
    @Body() dto: SubirEvidenciaDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { creada, foto } = await this.servicio.subir(req.user, archivo, dto);
    res.status(creada ? 201 : 200);
    return foto;
  }

  @Get()
  listar(@Req() req: RequestConUsuario, @Query() filtro: FiltroEvidenciasDto) {
    return this.servicio.listar(req.user, filtro);
  }

  @Get(':id/archivo')
  async archivo(
    @Req() req: RequestConUsuario,
    @Param('id', ParseIntPipe) id: number,
    @Res({ passthrough: true }) res: Response,
    @Query('tam') tam?: string,
  ) {
    const datos = await this.servicio.archivo(req.user, id, tam === 'miniatura');
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
    return new StreamableFile(datos);
  }

  @Delete(':id')
  @HttpCode(204)
  async borrar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number) {
    await this.servicio.borrar(req.user, id);
  }

  @RequierePermisos('AGRO_ACTIVIDADES')
  @Patch(':id/ocultar')
  ocultar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: OcultarEvidenciaDto) {
    return this.servicio.ocultar(req.user, id, dto);
  }
}

/**
 * Catálogo de tipos de actividad: nombre, color, app que lo registra, si consume
 * insumos y cuántas fotos de evidencia exige (antes solo se cambiaba por SQL).
 */
@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('AGRO_RECOMENDACIONES')
@Controller('agronomia/configuracion/tipos-tarea')
export class TiposTareaController {
  constructor(private readonly servicio: ConfiguracionService) {}

  @Get()
  listar() {
    return this.servicio.tipos();
  }

  @Post()
  crear(@Req() req: RequestConUsuario, @Body() dto: TipoTareaDto) {
    return this.servicio.crearTipo(req.user, dto);
  }

  @Put(':id')
  actualizar(@Req() req: RequestConUsuario, @Param('id', ParseIntPipe) id: number, @Body() dto: TipoTareaDto) {
    return this.servicio.actualizarTipo(req.user, id, dto);
  }
}

/**
 * Datos de los sensores de Monitoreo ambiental (Pallaroso), solo lectura: última
 * lectura de cada sensor, su serie diaria y las lecturas recientes.
 */
@UseGuards(SesionGuard, PermisosGuard)
@RequierePermisos('MONITOREO_CONSULTAR', 'AGRO_LOTES')
@Controller('agronomia/sensores')
export class SensoresController {
  constructor(private readonly condiciones: CondicionesService) {}

  @Get()
  listar(
    @Query('lote_id', enteroOpcional) loteId?: number,
    @Query('dias', new DefaultValuePipe(7), ParseIntPipe) dias = 7,
  ) {
    if (dias < 1 || dias > 90) throw new BadRequestException('dias debe estar entre 1 y 90');
    return this.condiciones.general(loteId, dias);
  }
}
