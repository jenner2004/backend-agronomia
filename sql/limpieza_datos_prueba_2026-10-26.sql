-- =============================================================================
-- Limpieza de una sola vez en guanabana3_full (26/10/2026). NO es parte del
-- script del módulo: borra los datos «PRUEBA» que se crearon al probar la
-- auditoría, la prioridad y los reportes en el navegador, y sus filas de
-- auditoría (ids 6 a 26). Corrige además el teléfono guardado como el texto 'NULL'.
--
-- Antes de borrar comprueba que cada id siga siendo el registro de prueba
-- esperado; si algo no coincide, se detiene y no borra nada (una transacción).
-- No toca el curso «Aguacate» ni la fila 27 de auditoría, que son reales.
-- =============================================================================
BEGIN;

DO $$
DECLARE
  esperados text[] := ARRAY[
    (SELECT 'planificaciones 1,2,3: ' || count(*) FROM planificaciones
      WHERE (id, titulo) IN ((1, 'PRUEBA auditoria navegador'), (2, 'PRUEBA 2 navegador'), (3, 'PRUEBA prioridad alta'))),
    (SELECT 'insumo 1: ' || count(*) FROM insumos WHERE id = 1 AND nombre = 'PRUEBA insumo navegador'),
    (SELECT 'lote 6: ' || count(*) FROM lotes WHERE id = 6 AND codigo_lote = 'PRB1'),
    (SELECT 'curso 2: ' || count(*) FROM cursos WHERE id = 2 AND nombre = 'PRUEBA curso navegador'),
    (SELECT 'recomendacion 99: ' || count(*) FROM recomendaciones WHERE id = 99 AND titulo = 'PRUEBA recomendacion navegador')];
BEGIN
  IF esperados <> ARRAY['planificaciones 1,2,3: 3', 'insumo 1: 1', 'lote 6: 1', 'curso 2: 1', 'recomendacion 99: 1'] THEN
    RAISE EXCEPTION 'Los ids ya no corresponden a los datos de prueba: %', esperados;
  END IF;
  -- Nada real debe colgar de lo que se borra.
  IF EXISTS (SELECT 1 FROM tareas WHERE planificacion_id IN (1, 2, 3) AND id NOT IN (6, 8))
     OR EXISTS (SELECT 1 FROM tareas WHERE lote_id = 6)
     OR EXISTS (SELECT 1 FROM planificaciones WHERE lote_id = 6 OR curso_id = 2 OR recomendacion_id = 99)
     OR EXISTS (SELECT 1 FROM plantas WHERE lote_id = 6)
     OR EXISTS (SELECT 1 FROM dispositivos WHERE lote_id = 6)
     OR EXISTS (SELECT 1 FROM tarea_insumos WHERE insumo_id = 1)
     OR EXISTS (SELECT 1 FROM registros WHERE tarea_id IN (6, 8))
     OR EXISTS (SELECT 1 FROM productos WHERE tarea_origen_id IN (6, 8)) THEN
    RAISE EXCEPTION 'Hay datos nuevos que dependen de los de prueba; revisar antes de borrar';
  END IF;
  IF (SELECT count(*) FROM auditoria WHERE id BETWEEN 6 AND 26 AND usuario_id = 26) <> 21 THEN
    RAISE EXCEPTION 'Las filas 6 a 26 de auditoria ya no son las de las pruebas';
  END IF;
END $$;

-- Actividades de prueba con sus asignaciones (planificacion_insumos se borra en cascada)
DELETE FROM tareas WHERE id IN (6, 8);
DELETE FROM planificaciones WHERE id IN (1, 2, 3);
-- Insumo de prueba con su historial de stock
DELETE FROM movimientos_insumo WHERE insumo_id = 1;
DELETE FROM insumos WHERE id = 1;
-- Lote, curso y recomendación de prueba (descartes e inscritos, en cascada)
DELETE FROM lotes WHERE id = 6;
DELETE FROM cursos WHERE id = 2;
DELETE FROM recomendaciones WHERE id = 99;
-- Sus filas de auditoría
DELETE FROM auditoria WHERE id BETWEEN 6 AND 26;

-- Teléfono guardado como texto
UPDATE usuarios SET telefono = NULL WHERE telefono = 'NULL';

COMMIT;
