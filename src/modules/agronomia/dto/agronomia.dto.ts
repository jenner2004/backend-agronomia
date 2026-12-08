import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
  type ValidationArguments,
} from 'class-validator';

/** Recorta espacios y convierte "" en undefined (para que @IsOptional aplique). */
const limpiar = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const recortado = value.trim().replace(/\s+/g, ' ');
  return recortado === '' ? undefined : recortado;
};
/** "" o null → undefined en campos numéricos opcionales. */
const vacioANulo = ({ value }: { value: unknown }) =>
  value === '' || value === null ? undefined : value;

const FECHA = { strict: true, strictSeparator: true };
/** Dice qué campo falta o tiene mal la fecha (antes solo decía «Fecha inválida»). */
const nombreCampo = (a: ValidationArguments) => `«${a.property.replace(/_/g, ' ')}»`;
const MSJ_FECHA = {
  message: (a: ValidationArguments) =>
    a.value === undefined || a.value === null || a.value === ''
      ? `Falta la fecha ${nombreCampo(a)}`
      : `La fecha ${nombreCampo(a)} no es válida (formato AAAA-MM-DD)`,
};
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;
const MSJ_HORA = {
  message: (a: ValidationArguments) => `La hora ${nombreCampo(a)} no es válida (formato HH:MM)`,
};

export const ETAPAS_LOTE = ['PREPARACION_TERRENO', 'PLANTADO'] as const;
export const CATEGORIAS_INSUMO = [
  'FERTILIZANTE',
  'ABONO',
  'PLAGUICIDA',
  'AGUA',
  'SEMILLA',
  'HERRAMIENTA',
  'OTRO',
] as const;
/** Unidades de medida de los insumos (lista cerrada para no tener «kg», «Kg» y «kilos» a la vez). */
export const UNIDADES_INSUMO = ['kg', 'g', 'lb', 'qq', 'L', 'mL', 'gal', 'saco', 'funda', 'unidad'] as const;
export const PRIORIDADES = ['ALTA', 'MEDIA', 'BAJA'] as const;
export const ESTADOS_TAREA = ['PENDIENTE', 'EN_PROCESO', 'FINALIZADA'] as const;

// ------------------------------------------------------------------ rangos

export class RangoFechasDto {
  @IsISO8601(FECHA, MSJ_FECHA)
  desde: string;

  @IsISO8601(FECHA, MSJ_FECHA)
  hasta: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  lote_id?: number;
}

/** Filtros comunes de los reportes. */
export class FiltroReporteDto extends RangoFechasDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  curso_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  tipo_tarea_id?: number;
}

/** Historial de actividades (HU02): los filtros de los reportes más una búsqueda de texto. */
export class FiltroHistorialDto extends FiltroReporteDto {
  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(100)
  busqueda?: string;
}

/**
 * Seguimiento de tareas: las actividades asignadas y cómo va cada estudiante.
 * `estado` ABIERTAS = las que tienen tareas sin terminar (también las vencidas de
 * antes del periodo); `mias` = solo las que planificó el usuario.
 */
export class FiltroSeguimientoDto extends FiltroHistorialDto {
  @IsOptional()
  @IsIn(['ABIERTAS', 'TODAS'])
  estado?: 'ABIERTAS' | 'TODAS';

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  mias?: boolean;
}

/**
 * Filtros del panel (HU03). Todos opcionales: sin periodo se usa el mes en curso.
 * Las cifras «de hoy» (tareas de hoy, vencidas) solo usan el lote y el tipo.
 */
export class FiltroPanelDto {
  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  desde?: string;

  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  hasta?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  lote_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  tipo_tarea_id?: number;
}

/** Búsqueda general de información agronómica. */
export class BusquedaDto {
  @Transform(limpiar)
  @IsString({ message: 'Escribe qué buscar' })
  @Length(2, 100, { message: 'Escribe al menos 2 caracteres' })
  q: string;
}

// ------------------------------------------------------------------ lotes

export class CrearLoteDto {
  @Transform(limpiar)
  @IsString()
  @Length(1, 50, { message: 'El código debe tener entre 1 y 50 caracteres' })
  codigo_lote: string;

  @Transform(limpiar)
  @IsString()
  @Length(2, 100, { message: 'El nombre debe tener entre 2 y 100 caracteres' })
  nombre_lote: string;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(150)
  ubicacion?: string;

  @Transform(vacioANulo)
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Área inválida' })
  @IsPositive({ message: 'El área debe ser mayor que cero' })
  area_hectareas?: number;

  @IsIn(ETAPAS_LOTE, { message: 'Etapa inválida' })
  etapa: (typeof ETAPAS_LOTE)[number];

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt({ message: 'El número de árboles debe ser entero' })
  @Min(0)
  @Max(1000000)
  cantidad_arboles?: number;

  /** Fecha exacta de siembra. Si no se conoce, se envía la edad. */
  @Transform(limpiar)
  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  fecha_siembra?: string;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(80)
  edad_anios?: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(11)
  edad_meses?: number;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(60)
  variedad?: string;

  /** Terreno y rectángulo de su cuadrícula que ocupa el lote (filas y columnas desde 1). */
  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  terreno_id?: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(1)
  fila_inicio?: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(1)
  fila_fin?: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(1)
  col_inicio?: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(1)
  col_fin?: number;
}

export class ActualizarLoteDto extends CrearLoteDto {
  @IsOptional()
  @IsIn(['ACTIVO', 'INACTIVO'], { message: 'Estado inválido' })
  estado?: 'ACTIVO' | 'INACTIVO';
}

// ---------------------------------------------------------- terrenos

export const ESTADOS_PLANTA = ['ACTIVA', 'EN_PRODUCCION', 'ENFERMA', 'INACTIVA'] as const;

export class CrearTerrenoDto {
  /** Vacío al crear = el siguiente libre (T001, T002…); vacío al editar = se conserva. */
  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @Length(1, 20, { message: 'El código debe tener entre 1 y 20 caracteres' })
  codigo?: string;

  @Transform(limpiar)
  @IsString()
  @Length(2, 100, { message: 'El nombre debe tener entre 2 y 100 caracteres' })
  nombre: string;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(150)
  ubicacion?: string;

  /** Árboles por fila. */
  @IsInt({ message: 'Las columnas deben ser un número entero' })
  @Min(1)
  @Max(200)
  columnas: number;

  @IsInt({ message: 'Las filas deben ser un número entero' })
  @Min(1)
  @Max(200)
  filas: number;

  /** Marco de plantación en metros (por defecto 5 × 5). */
  @Transform(vacioANulo)
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Distancia inválida' })
  @Min(0.5)
  @Max(20)
  distancia_plantas_m?: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Distancia inválida' })
  @Min(0.5)
  @Max(20)
  distancia_filas_m?: number;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  observacion?: string;
}

/** Reparte un terreno vacío en N lotes rectangulares parecidos. */
export class RepartirTerrenoDto {
  @IsInt({ message: 'Indique en cuántos lotes repartir' })
  @Min(1)
  @Max(50)
  lotes: number;

  @IsIn(ETAPAS_LOTE, { message: 'Etapa inválida' })
  etapa: (typeof ETAPAS_LOTE)[number];

  @Transform(limpiar)
  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  fecha_siembra?: string;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(80)
  edad_anios?: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(11)
  edad_meses?: number;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(60)
  variedad?: string;
}

export class RetirarDto {
  @Transform(limpiar)
  @IsString()
  @Length(3, 500, { message: 'Indique el motivo (entre 3 y 500 caracteres)' })
  motivo: string;
}

// ------------------------------------------------------------- resultados

export const ESTADOS_REGISTRO = ['REGISTRADO', 'VALIDADO', 'ANULADO'] as const;

/** Filtro de los resultados que devuelven los estudiantes. */
export class FiltroResultadosDto {
  @IsOptional()
  @IsIn(ESTADOS_REGISTRO, { message: 'Estado de registro inválido' })
  estado?: (typeof ESTADOS_REGISTRO)[number];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  planificacion_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  lote_id?: number;
}

/** Filtro de las afectaciones que registra Sanidad. */
export class FiltroAfectacionesDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  lote_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  planificacion_id?: number;

  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  desde?: string;

  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  hasta?: string;
}

/** Validar o anular (con motivo) un registro; REGISTRADO lo devuelve a revisión. */
export class ValidacionRegistroDto {
  @IsIn(ESTADOS_REGISTRO, { message: 'Estado de registro inválido' })
  estado: (typeof ESTADOS_REGISTRO)[number];

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @Length(3, 500, { message: 'El motivo debe tener entre 3 y 500 caracteres' })
  motivo?: string;
}

/** Estado de un árbol o resiembra (nueva fecha de siembra). */
export class ActualizarPlantaDto {
  @IsOptional()
  @IsIn(ESTADOS_PLANTA, { message: 'Estado de planta inválido' })
  estado_planta?: (typeof ESTADOS_PLANTA)[number];

  @Transform(limpiar)
  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  fecha_siembra?: string;
}

// ---------------------------------------------------------- planificaciones

export class InsumoPlanificadoDto {
  @IsInt()
  insumo_id: number;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Cantidad inválida' })
  @IsPositive({ message: 'La cantidad debe ser mayor que cero' })
  cantidad: number;
}

export class RepeticionDto {
  @IsInt()
  @Min(1, { message: 'Repetir cada al menos 1 día' })
  @Max(365)
  cada_dias: number;

  @IsISO8601(FECHA, MSJ_FECHA)
  hasta: string;
}

export class CrearPlanificacionDto {
  @Transform(limpiar)
  @IsString()
  @Length(2, 150, { message: 'El título debe tener entre 2 y 150 caracteres' })
  titulo: string;

  @IsInt({ message: 'Seleccione el tipo de actividad' })
  tipo_tarea_id: number;

  @IsInt({ message: 'Seleccione el lote' })
  lote_id: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  planta_id?: number;

  /** Plantas concretas del lote (vacío = todo el lote). */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  plantas?: number[];

  @IsISO8601(FECHA, MSJ_FECHA)
  fecha: string;

  @Transform(limpiar)
  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  fecha_fin?: string;

  @Transform(limpiar)
  @IsOptional()
  @Matches(HORA, MSJ_HORA)
  hora_inicio?: string;

  @Transform(limpiar)
  @IsOptional()
  @Matches(HORA, MSJ_HORA)
  hora_fin?: string;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  observacion?: string;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  recomendacion_id?: number;

  /** Si no se indica, se toma la de la recomendación o, sin ella, MEDIA. */
  @IsOptional()
  @IsIn(PRIORIDADES, { message: 'Prioridad inválida' })
  prioridad?: (typeof PRIORIDADES)[number];

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  curso_id?: number;

  /** Estudiantes a los que se asigna de una vez (vacío = se asigna después). */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  estudiantes?: number[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => InsumoPlanificadoDto)
  insumos?: InsumoPlanificadoDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => RepeticionDto)
  repetir?: RepeticionDto;
}

export class ActualizarPlanificacionDto {
  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @Length(2, 150, { message: 'El título debe tener entre 2 y 150 caracteres' })
  titulo?: string;

  /** Plantas concretas del lote (vacío = todo el lote). */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  plantas?: number[];

  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  fecha?: string;

  /** null quita la fecha final (la actividad dura un solo día). */
  @IsOptional()
  @IsISO8601(FECHA, MSJ_FECHA)
  fecha_fin?: string | null;

  @IsOptional()
  @Matches(HORA, MSJ_HORA)
  hora_inicio?: string | null;

  @IsOptional()
  @Matches(HORA, MSJ_HORA)
  hora_fin?: string | null;

  @IsOptional()
  @IsIn(PRIORIDADES, { message: 'Prioridad inválida' })
  prioridad?: (typeof PRIORIDADES)[number];

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  observacion?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => InsumoPlanificadoDto)
  insumos?: InsumoPlanificadoDto[];
}

export class AsignarEstudiantesDto {
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  estudiantes: number[];

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  curso_id?: number;
}

export class DescartarSugerenciaDto {
  @IsInt()
  lote_id: number;

  @IsInt()
  recomendacion_id: number;

  /** Cualquier fecha del mes que se descarta. */
  @IsISO8601(FECHA, MSJ_FECHA)
  fecha: string;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  motivo?: string;
}

// ------------------------------------------------------------------ insumos

export class CrearInsumoDto {
  @Transform(limpiar)
  @IsString()
  @Length(2, 100, { message: 'El nombre debe tener entre 2 y 100 caracteres' })
  nombre: string;

  @IsIn(CATEGORIAS_INSUMO, { message: 'Categoría inválida' })
  categoria: (typeof CATEGORIAS_INSUMO)[number];

  @IsIn(UNIDADES_INSUMO, { message: 'Unidad inválida: elija una de la lista' })
  unidad: (typeof UNIDADES_INSUMO)[number];

  @Transform(vacioANulo)
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  stock_inicial?: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  stock_minimo?: number;
}

export class ActualizarInsumoDto {
  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @Length(2, 100, { message: 'El nombre debe tener entre 2 y 100 caracteres' })
  nombre?: string;

  @IsOptional()
  @IsIn(CATEGORIAS_INSUMO, { message: 'Categoría inválida' })
  categoria?: (typeof CATEGORIAS_INSUMO)[number];

  @IsOptional()
  @IsIn(UNIDADES_INSUMO, { message: 'Unidad inválida: elija una de la lista' })
  unidad?: (typeof UNIDADES_INSUMO)[number];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  stock_minimo?: number;

  @IsOptional()
  @IsIn(['ACTIVO', 'INACTIVO'], { message: 'Estado inválido' })
  estado?: 'ACTIVO' | 'INACTIVO';
}

export class MovimientoInsumoDto {
  /** ENTRADA suma al stock; AJUSTE fija el stock contado físicamente. */
  @IsIn(['ENTRADA', 'AJUSTE'], { message: 'Tipo de movimiento inválido' })
  tipo: 'ENTRADA' | 'AJUSTE';

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Cantidad inválida' })
  @Min(0)
  cantidad: number;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  observacion?: string;
}

// ------------------------------------------------------------------- cursos

export class CrearCursoDto {
  @Transform(limpiar)
  @IsString()
  @Length(2, 100, { message: 'El nombre debe tener entre 2 y 100 caracteres' })
  nombre: string;

  @IsInt({ message: 'Seleccione la carrera' })
  carrera_id: number;

  @Transform(limpiar)
  @IsString()
  @Matches(/^\d{4}-(1|2)$/, { message: 'Periodo inválido (ej. 2026-2)' })
  periodo: string;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  semestre?: number;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(5)
  paralelo?: string;
}

export class ActualizarCursoDto extends CrearCursoDto {
  @IsOptional()
  @IsBoolean()
  activo?: boolean;
}

export class EstudiantesCursoDto {
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  estudiantes: number[];
}

// ---------------------------------------------------------- recomendaciones

export class RecomendacionDto {
  @Transform(limpiar)
  @IsString()
  @Length(3, 150, { message: 'El título debe tener entre 3 y 150 caracteres' })
  titulo: string;

  @Transform(limpiar)
  @IsString()
  @Length(3, 2000, { message: 'Describa la recomendación' })
  descripcion: string;

  @IsInt({ message: 'Seleccione el tipo de actividad' })
  tipo_tarea_id: number;

  @IsIn(ETAPAS_LOTE, { message: 'Etapa inválida' })
  etapa_lote: (typeof ETAPAS_LOTE)[number];

  @IsInt()
  @Min(0)
  edad_min_meses: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(0)
  edad_max_meses?: number;

  @IsInt()
  @Min(1)
  @Max(12)
  mes_inicio: number;

  @IsInt()
  @Min(1)
  @Max(12)
  mes_fin: number;

  @Transform(vacioANulo)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  frecuencia_dias?: number;

  @IsIn(PRIORIDADES, { message: 'Prioridad inválida' })
  prioridad: (typeof PRIORIDADES)[number];

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(200)
  fuente?: string;

  @IsOptional()
  @IsBoolean()
  activo?: boolean;
}

// ------------------------------------------------------------------- tareas

export class EstadoTareaDto {
  @IsIn(ESTADOS_TAREA, { message: 'Estado inválido' })
  estado: (typeof ESTADOS_TAREA)[number];

  /** Cuándo se terminó de verdad (apps que sincronizan sin conexión); fecha y hora ISO 8601. */
  @IsOptional()
  @IsISO8601({ strict: true }, { message: 'fecha_finalizacion debe ser fecha y hora ISO 8601' })
  fecha_finalizacion?: string;
}

export class DiaReinspeccionDto {
  @IsIn(['LEVE', 'MODERADA', 'SEVERA'], { message: 'Severidad inválida' })
  severidad: 'LEVE' | 'MODERADA' | 'SEVERA';

  @IsInt()
  @Min(1)
  @Max(90, { message: 'Máximo 90 días' })
  dias: number;
}

export class DiasReinspeccionDto {
  @IsArray()
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => DiaReinspeccionDto)
  dias: DiaReinspeccionDto[];
}

export class ConsumoInsumoDto {
  @IsInt()
  insumo_id: number;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Cantidad inválida' })
  @Min(0)
  cantidad_usada: number;
}

// ------------------------------------------------------------ fotos de evidencia (v13)

/** Campos de texto del POST multipart /agronomia/evidencias (el archivo va en «archivo»). */
export class SubirEvidenciaDto {
  @IsUUID('all', { message: 'uuid debe ser un UUID' })
  uuid: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'tarea_id debe ser un número' })
  tarea_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'registro_id debe ser un número' })
  registro_id?: number;

  @IsOptional()
  @IsUUID('all', { message: 'registro_uuid debe ser un UUID' })
  registro_uuid?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'afectacion_evento_id debe ser un número' })
  afectacion_evento_id?: number;

  /** Alternativa a afectacion_evento_id: el id_cliente (uuid) que el celular de Sanidad dio al evento. */
  @IsOptional()
  @IsUUID('all', { message: 'afectacion_evento_uuid debe ser un UUID' })
  afectacion_evento_uuid?: string;

  @IsOptional()
  @IsISO8601({ strict: true }, { message: 'tomada_en debe ser fecha y hora ISO 8601' })
  tomada_en?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 }, { message: 'Latitud inválida' })
  @Min(-90)
  @Max(90)
  latitud?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 }, { message: 'Longitud inválida' })
  @Min(-180)
  @Max(180)
  longitud?: number;
}

export class FiltroEvidenciasDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  tarea_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  registro_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  afectacion_evento_id?: number;
}

export class OcultarEvidenciaDto {
  @IsBoolean()
  oculta: boolean;

  @IsOptional()
  @IsString()
  @Length(3, 300, { message: 'El motivo debe tener entre 3 y 300 caracteres' })
  motivo?: string;
}

// ------------------------------------------------------- tipos de actividad

export const APPS_REGISTRO = ['PRODUCCION', 'SANIDAD'] as const;
export const ESTADOS_TIPO = ['ACTIVO', 'INACTIVO'] as const;

/** Catálogo de tipos de actividad (los campos que devuelve cada app no se editan aquí). */
export class TipoTareaDto {
  @Transform(limpiar)
  @IsString()
  @Length(3, 100, { message: 'El nombre debe tener entre 3 y 100 caracteres' })
  nombre: string;

  @Transform(limpiar)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  descripcion?: string;

  @Transform(limpiar)
  @IsOptional()
  @Matches(/^#[0-9A-Fa-f]{6}$/, { message: 'Color inválido (formato #RRGGBB)' })
  color?: string;

  @IsBoolean()
  consume_insumos: boolean;

  @IsIn(APPS_REGISTRO, { message: 'App de registro inválida' })
  app_registro: (typeof APPS_REGISTRO)[number];

  @IsInt()
  @Min(0, { message: 'Las fotos mínimas van de 0 a 5' })
  @Max(5, { message: 'Las fotos mínimas van de 0 a 5' })
  fotos_minimas: number;

  @IsIn(ESTADOS_TIPO, { message: 'Estado inválido' })
  estado: (typeof ESTADOS_TIPO)[number];
}
