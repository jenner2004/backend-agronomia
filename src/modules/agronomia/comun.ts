import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';
import type { DataSource, EntityManager } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { Role } from '../../common/enums/roles.enum';

export type RequestConUsuario = Request & { user: UsuarioSesion };

export const esAdmin = (actor: UsuarioSesion) => actor.rol === Role.ADMINISTRADOR;

/** Edad en meses de una plantación a la fecha `referencia` (expresión SQL). */
export const edadMesesSql = (fechaSiembra: string, referencia = 'current_date') =>
  `(extract(year FROM age(${referencia}, ${fechaSiembra})) * 12
    + extract(month FROM age(${referencia}, ${fechaSiembra})))::int`;

/** Escapa los comodines de LIKE para que «%» o «_» se busquen literalmente. */
export const escaparLike = (texto: string) => texto.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Valida un rango de fechas AAAA-MM-DD y su tamaño máximo en días. */
export function validarRango(desde: string, hasta: string, maxDias = 100) {
  const dias = (Date.parse(hasta) - Date.parse(desde)) / 86_400_000;
  if (dias < 0) throw new BadRequestException('La fecha final no puede ser anterior a la inicial');
  if (dias > maxDias) throw new BadRequestException(`El rango no puede superar ${maxDias} días`);
}

/** Suma días a una fecha AAAA-MM-DD sin pasar por la zona horaria local. */
export function sumarDias(fecha: string, dias: number) {
  const d = new Date(`${fecha}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

export const hoy = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });

/**
 * Campos que devuelve el estudiante para un tipo de tarea, con su etiqueta
 * (expresión SQL; `tipo` = columna con el id del tipo de tarea).
 */
export const camposDelTipo = (tipo: string) => `coalesce((
  SELECT json_agg(json_build_object('campo', c.campo, 'etiqueta', c.etiqueta, 'unidad', c.unidad,
                                    'obligatorio', c.obligatorio, 'opciones', c.opciones)
                  ORDER BY c.orden, c.campo)
    FROM tipos_tarea_campos c WHERE c.tipo_tarea_id = ${tipo}), '[]')`;

/** Plantas concretas de una actividad (expresión SQL; vacío = todo el lote). */
export const plantasDeActividad = (planificacion: string) => `coalesce((
  SELECT json_agg(json_build_object('id', pl.id, 'codigo_planta', pl.codigo_planta, 'fila', pl.fila,
                                    'columna', pl.columna, 'estado_planta', pl.estado_planta)
                  ORDER BY pl.fila, pl.columna, pl.codigo_planta)
    FROM planificacion_plantas pp JOIN plantas pl ON pl.id = pp.planta_id
   WHERE pp.planificacion_id = ${planificacion}), '[]')`;

/** Día (hora de Ecuador) en que se terminó la tarea con ese alias (expresión SQL). */
export const diaFinalizacion = (t = 't') => `(${t}.fecha_finalizacion AT TIME ZONE 'America/Guayaquil')::date`;
/** La tarea se terminó a más tardar en su fecha límite (expresión SQL; falsa si no se sabe cuándo). */
export const terminadaATiempo = (t = 't') => `${diaFinalizacion(t)} <= ${t}.fecha_fin`;

export interface EntradaAuditoria {
  tabla: string;
  accion: 'INSERT' | 'UPDATE' | 'DELETE';
  registroId: number | null;
  descripcion: string;
}

/**
 * Deja constancia en la tabla auditoria (compartida por el grupo) de quién
 * dio de alta, cambió o canceló algo. Se llama con el EntityManager de la
 * transacción del cambio para que ambos se guarden juntos o ninguno.
 *
 * No se llena auditoria.tarea_id: su llave foránea no tiene ON DELETE y
 * bloquearía quitar asignaciones; la tarea queda en tabla_afectada/registro_id.
 */
export async function auditar(
  m: EntityManager | DataSource,
  actor: UsuarioSesion,
  ...entradas: EntradaAuditoria[]
) {
  if (!entradas.length) return;
  await m.query(
    `INSERT INTO auditoria (usuario_id, tabla_afectada, accion, registro_id, descripcion)
     SELECT $1, t, a::auditoria_accion_enum, r, d
       FROM unnest($2::text[], $3::text[], $4::int[], $5::text[]) AS e(t, a, r, d)`,
    [
      actor.sub,
      entradas.map((e) => e.tabla),
      entradas.map((e) => e.accion),
      entradas.map((e) => e.registroId),
      entradas.map((e) => e.descripcion),
    ],
  );
}
