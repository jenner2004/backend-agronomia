import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { auditar, camposDelTipo, diaFinalizacion, plantasDeActividad } from './comun';
import { FiltroResultadosDto, ValidacionRegistroDto } from './dto/agronomia.dto';

/** Columnas genéricas de `registros` que puede etiquetar `tipos_tarea_campos`. */
const CAMPOS = ['entero_1', 'entero_2', 'entero_3', 'decimal_1', 'decimal_2', 'texto_1', 'texto_2', 'fecha_1', 'fecha_2'];

const TEXTO_ESTADO: Record<string, string> = { REGISTRADO: 'por revisar', VALIDADO: 'validado', ANULADO: 'anulado' };

interface CampoTipo {
  campo: string;
  etiqueta: string;
  unidad: string | null;
  obligatorio: boolean;
}

/**
 * Resultados que devuelven los estudiantes (tabla `registros`, que escribe la
 * app de Producción). El ERP solo los muestra con sus etiquetas y cambia su
 * estado: validar o anular. El motivo y quién lo hizo quedan en `auditoria`.
 */
@Injectable()
export class ResultadosService {
  constructor(private readonly db: DataSource) {}

  private consulta(donde: string) {
    return `
      SELECT rg.id, rg.tarea_id, rg.estado, rg.descripcion,
             rg.entero_1, rg.entero_2, rg.entero_3, rg.decimal_1::float8 AS decimal_1, rg.decimal_2::float8 AS decimal_2,
             rg.texto_1, rg.texto_2, rg.fecha_1::text AS fecha_1, rg.fecha_2::text AS fecha_2,
             t.estado AS estado_tarea, t.fecha_inicio::text AS fecha_inicio, t.fecha_fin::text AS fecha_fin,
             ${diaFinalizacion()}::text AS fecha_finalizacion,
             t.planificacion_id, p.titulo, t.tipo_tarea_id, tt.nombre_tarea AS tipo, tt.color,
             t.lote_id, l.nombre_lote AS lote,
             t.usuario_id, trim(u.nombres || ' ' || u.apellidos) AS estudiante,
             CASE WHEN p.id IS NOT NULL THEN ${plantasDeActividad('p.id')} ELSE '[]' END AS plantas,
             ${camposDelTipo('t.tipo_tarea_id')} AS campos,
             coalesce((SELECT json_agg(json_build_object('nombre', i.nombre, 'unidad', i.unidad,
                                                         'usado', ti.cantidad_usada::float8) ORDER BY i.nombre)
                         FROM tarea_insumos ti JOIN insumos i ON i.id = ti.insumo_id
                        WHERE ti.tarea_id = t.id), '[]') AS insumos,
             (SELECT a.descripcion FROM auditoria a
               WHERE a.tabla_afectada = 'registros' AND a.registro_id = rg.id
               ORDER BY a.id DESC LIMIT 1) AS ultima_revision
        FROM registros rg
        JOIN tareas t ON t.id = rg.tarea_id
        JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
        JOIN lotes l ON l.id = t.lote_id
        JOIN usuarios u ON u.id = t.usuario_id
        LEFT JOIN planificaciones p ON p.id = t.planificacion_id
       WHERE ${donde}`;
  }

  /** Los valores llenos del registro, cada uno con la etiqueta de su tipo de tarea. */
  private conEtiquetas(fila: Record<string, unknown> & { campos: CampoTipo[] }) {
    const datos = CAMPOS.filter((c) => fila[c] !== null && fila[c] !== undefined).map((c) => {
      const def = fila.campos.find((x) => x.campo === c);
      return { campo: c, etiqueta: def?.etiqueta ?? c, unidad: def?.unidad ?? null, valor: fila[c] };
    });
    const faltan = fila.campos.filter((x) => x.obligatorio && (fila[x.campo] === null || fila[x.campo] === undefined));
    const resto = Object.fromEntries(Object.entries(fila).filter(([k]) => !CAMPOS.includes(k) && k !== 'campos'));
    return { ...resto, datos, faltan: faltan.map((x) => x.etiqueta) };
  }

  async listar(filtro: FiltroResultadosDto) {
    const filas = await this.db.query(
      `${this.consulta(`($1::registros_estado_enum IS NULL OR rg.estado = $1)
                         AND ($2::int IS NULL OR t.planificacion_id = $2)
                         AND ($3::int IS NULL OR t.lote_id = $3)`)}
       ORDER BY t.fecha_finalizacion DESC NULLS LAST, rg.id DESC
       LIMIT 500`,
      [filtro.estado ?? null, filtro.planificacion_id ?? null, filtro.lote_id ?? null],
    );
    return filas.map((f: Record<string, unknown> & { campos: CampoTipo[] }) => this.conEtiquetas(f));
  }

  async obtener(id: number, m: EntityManager | DataSource = this.db) {
    const [fila] = await m.query(this.consulta('rg.id = $1'), [id]);
    if (!fila) throw new NotFoundException('Registro no encontrado');
    return this.conEtiquetas(fila);
  }

  /** Cuántos registros esperan revisión (para el panel y el menú). */
  async porRevisar() {
    const [{ n }] = await this.db.query(`SELECT count(*)::int AS n FROM registros WHERE estado = 'REGISTRADO'`);
    return { por_revisar: n as number };
  }

  async validar(actor: UsuarioSesion, id: number, dto: ValidacionRegistroDto) {
    if (dto.estado === 'ANULADO' && !dto.motivo) {
      throw new BadRequestException('Indique el motivo para anular el registro');
    }
    return this.db.transaction(async (m) => {
      const [actual] = await m.query(
        `SELECT rg.estado, t.usuario_id, tt.nombre_tarea AS tipo
           FROM registros rg JOIN tareas t ON t.id = rg.tarea_id JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
          WHERE rg.id = $1 FOR UPDATE OF rg`,
        [id],
      );
      if (!actual) throw new NotFoundException('Registro no encontrado');
      if (actual.estado === dto.estado) {
        throw new BadRequestException(`El registro ya está ${TEXTO_ESTADO[dto.estado]}`);
      }
      await m.query(`UPDATE registros SET estado = $2 WHERE id = $1`, [id, dto.estado]);
      await auditar(m, actor, {
        tabla: 'registros',
        accion: 'UPDATE',
        registroId: id,
        descripcion:
          `Registro de ${actual.tipo} ${TEXTO_ESTADO[dto.estado]} (antes ${TEXTO_ESTADO[actual.estado]})` +
          (dto.motivo ? `. Motivo: ${dto.motivo}` : ''),
      });
      return this.obtener(id, m);
    });
  }
}
