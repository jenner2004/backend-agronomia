-- =============================================================================
-- Retiro de una sola vez en guanabana3_full (26/10/2026). NO es parte del script
-- del módulo. Los 5 lotes iniciales (L001 a L005) eran datos de ejemplo: desde la
-- versión 8 los lotes nacen dentro de un terreno. No se borran, porque tienen
-- tareas y registros de Producción y dispositivos de Monitoreo: se retiran
-- (estado INACTIVO), igual que hace el ERP al retirar un lote o un terreno.
--   · sus tareas pendientes o en proceso → CANCELADA
--   · sus actividades activas del calendario → CANCELADA
--   · sus plantas → INACTIVA
-- Los dispositivos de Monitoreo no se tocan (son de ese módulo).
-- Se detiene sin cambiar nada si los ids ya no son esos lotes.
-- =============================================================================
BEGIN;

DO $$ BEGIN
  IF (SELECT count(*) FROM lotes WHERE (id, codigo_lote) IN ((1,'L001'),(2,'L002'),(3,'L003'),(4,'L004'),(5,'L005'))) <> 5 THEN
    RAISE EXCEPTION 'Los ids 1 a 5 ya no son los lotes L001 a L005';
  END IF;
END $$;

WITH t AS (
  UPDATE tareas SET estado = 'CANCELADA'
   WHERE lote_id IN (1, 2, 3, 4, 5) AND estado IN ('PENDIENTE', 'EN_PROCESO')
  RETURNING id, lote_id)
INSERT INTO auditoria (usuario_id, tabla_afectada, accion, registro_id, descripcion)
SELECT NULL, 'tareas', 'UPDATE', id, 'Tarea cancelada al retirar el lote ' || lote_id || ' (datos de ejemplo)' FROM t;

WITH p AS (
  UPDATE planificaciones SET estado = 'CANCELADA'
   WHERE lote_id IN (1, 2, 3, 4, 5) AND estado = 'ACTIVA'
  RETURNING id, lote_id)
INSERT INTO auditoria (usuario_id, tabla_afectada, accion, registro_id, descripcion)
SELECT NULL, 'planificaciones', 'UPDATE', id, 'Actividad cancelada al retirar el lote ' || lote_id || ' (datos de ejemplo)' FROM p;

UPDATE plantas SET estado_planta = 'INACTIVA' WHERE lote_id IN (1, 2, 3, 4, 5);

WITH l AS (
  UPDATE lotes SET estado = 'INACTIVO' WHERE id IN (1, 2, 3, 4, 5) AND estado = 'ACTIVO'
  RETURNING id, codigo_lote, nombre_lote)
INSERT INTO auditoria (usuario_id, tabla_afectada, accion, registro_id, descripcion)
SELECT NULL, 'lotes', 'UPDATE', id, 'Lote ' || codigo_lote || ' «' || nombre_lote || '» retirado: datos de ejemplo previos a los terrenos' FROM l;

COMMIT;
