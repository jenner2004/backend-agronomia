import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';
import { QueryFailedError } from 'typeorm';

/** Códigos de PostgreSQL de las restricciones que se informan como 4xx. */
const PG_UNIQUE_VIOLATION = '23505';
const PG_FOREIGN_KEY_VIOLATION = '23503';
const PG_CHECK_VIOLATION = '23514';

/** Mensaje para el usuario según la restricción de la base que se violó. */
const MENSAJES_RESTRICCION: Record<string, string> = {
  insumos_nombre_key: 'Ya existe un insumo con ese nombre',
  uq_cursos: 'Ya existe ese curso en el periodo indicado',
  recomendaciones_titulo_key: 'Ya existe una recomendación con ese título',
  lotes_codigo_lote_key: 'Ya existe un lote con ese código',
  uq_tareas_planif_usuario: 'El estudiante ya está asignado a esa actividad',
  insumos_stock_actual_check: 'No hay stock suficiente del insumo',
  chk_planif_fechas: 'La fecha final no puede ser anterior a la inicial',
  chk_planif_horas: 'La hora final debe ser posterior a la hora inicial',
  chk_tareas_fechas: 'La fecha final no puede ser anterior a la inicial',
  chk_lotes_plantado_con_fecha: 'Un lote plantado necesita la fecha de siembra o su edad',
  fk_planif_planta_del_lote: 'La planta seleccionada no pertenece al lote',
  fk_tareas_planta_del_lote: 'La planta seleccionada no pertenece al lote',
  terrenos_codigo_key: 'Ya existe un terreno con ese código',
  chk_lotes_dentro_terreno: 'El lote se sale del terreno',
  chk_lotes_sin_solape: 'El lote se monta sobre otro lote del terreno',
  chk_lotes_terreno_activo: 'El terreno está retirado',
  plantas_codigo_planta_key: 'Ya existe una planta con ese código',
};

@Catch(HttpException, QueryFailedError)
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: HttpException | QueryFailedError, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    if (exception instanceof QueryFailedError) {
      const { code, constraint } = (exception.driverError ?? {}) as {
        code?: string;
        constraint?: string;
      };
      let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
      let message = 'Ocurrió un error en el servidor';
      if (code === PG_UNIQUE_VIOLATION) {
        status = HttpStatus.CONFLICT;
        message =
          MENSAJES_RESTRICCION[constraint ?? ''] ?? 'Ya existe un registro con esos datos';
      } else if (code === PG_FOREIGN_KEY_VIOLATION || code === PG_CHECK_VIOLATION) {
        status = HttpStatus.BAD_REQUEST;
        message =
          MENSAJES_RESTRICCION[constraint ?? ''] ??
          (code === PG_FOREIGN_KEY_VIOLATION
            ? 'El registro relacionado no existe o está en uso'
            : 'Los datos no cumplen las reglas de la base de datos');
      }
      response.status(status).json({
        success: false,
        statusCode: status,
        message,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const status = exception.getStatus
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const exceptionResponse = exception.getResponse();
    const message =
      typeof exceptionResponse === 'string'
        ? exceptionResponse
        : (exceptionResponse as { message?: string | string[] }).message ||
          exception.message;

    // Datos extra del error (p. ej. el 422 «Faltan fotos»: tarea_id, tiene, minimo).
    const extra =
      typeof exceptionResponse === 'object' && exceptionResponse !== null
        ? Object.fromEntries(
            Object.entries(exceptionResponse).filter(
              ([k]) => !['message', 'statusCode', 'error', 'success', 'timestamp'].includes(k),
            ),
          )
        : {};

    response.status(status).json({
      success: false,
      statusCode: status,
      message,
      ...extra,
      timestamp: new Date().toISOString(),
    });
  }
}
