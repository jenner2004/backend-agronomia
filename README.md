# backend-agronomia

API del módulo de **gestión agronómica** (ERP del cultivo de guanábana) del
proyecto de titulación de García Palma Jandry Jenner. Usa la **misma base
`guanabana3`** que el resto del sistema.

## Cómo encaja con los demás proyectos

- **backend-login** (Cárdenas) es el servicio de autenticación: este proyecto
  no verifica tokens por su cuenta. `SesionGuard` reenvía el token de cada
  petición a `GET /auth/me` de backend-login y usa el perfil y los permisos que
  devuelve. Por eso no necesita el `JWT_SECRET`, solo `AUTH_URL`.
- **frontend-agronomia** consume esta API. Se muestra incrustado dentro de
  **frontend-login**, que es quien maneja el inicio de sesión y el menú.

## Instalación

```bash
yarn install
cp .env.example .env     # completa DB_PASSWORD y DB_NAME
```

Ejecuta **una vez** en la base (después de las migraciones del grupo) el script
del módulo. Solo agrega columnas, tablas, vistas y permisos del módulo; se
puede ejecutar varias veces:

```bash
psql -U postgres -d guanabana3 -f sql/gestion_agronomica.sql
```

```bash
yarn start:dev     # http://localhost:3006
```

backend-login debe estar corriendo (por defecto en `http://localhost:3001`).

## Tablas del módulo

| Tabla | Para qué |
|-------|----------|
| `lotes`, `plantas`, `tipos_tarea`, `tareas` | Existentes del módulo; el script les agrega columnas y reglas (etapa, árboles y edad del lote; color y consumo de insumos por tipo; enlace de la tarea con su planificación) |
| `planificaciones` | Evento del calendario (qué, lote, día, hora, curso, repetición) |
| `cursos`, `curso_estudiantes` | Grupos de clase y sus estudiantes |
| `insumos`, `planificacion_insumos`, `tarea_insumos`, `movimientos_insumo` | Stock, cantidad planificada, cantidad usada e historial |
| `recomendaciones`, `recomendaciones_descartadas` | Sugerencias por edad del cultivo y mes |
| Vistas `v_lotes_edad`, `v_recomendaciones_lote`, `v_alertas_agro` | Edad de cada lote, sugerencias del mes y alertas del panel |

No modifica tablas de otros módulos (sesiones, registros, sensores, etc.).

## Endpoints (`/agronomia`, por permiso)

| Método | Ruta | Permiso | Descripción |
|--------|------|---------|-------------|
| GET | `/auth/me` | sesión | Perfil y permisos del usuario |
| GET | `/agronomia/panel` | `AGRO_DASHBOARD` | Indicadores, alertas, agenda, lotes y carga de la semana |
| GET | `/agronomia/catalogos` | cualquier `AGRO_*` | Tipos de actividad, lotes, insumos y cursos |
| GET | `/agronomia/estudiantes` | `AGRO_ACTIVIDADES` o `AGRO_CURSOS` | Estudiantes activos (`?busqueda=&carrera_id=&curso_id=`) |
| GET/POST/PUT | `/agronomia/lotes[/:id]` | `AGRO_LOTES` | Lotes con etapa, árboles y edad; `GET /:id` trae su resumen |
| GET/POST/PUT | `/agronomia/planificaciones[/:id]` | `AGRO_ACTIVIDADES` | Calendario (`?desde=&hasta=`); crear crea una tarea por estudiante |
| PUT | `/agronomia/planificaciones/:id/asignaciones` | `AGRO_ACTIVIDADES` | Reemplaza los estudiantes (no quita a quien ya empezó) |
| PATCH | `/agronomia/planificaciones/:id/cancelar?serie=` | `AGRO_ACTIVIDADES` | Cancela la actividad (y las siguientes de la serie) |
| GET/POST | `/agronomia/planificaciones/sugerencias[/descartar]` | `AGRO_ACTIVIDADES` | Sugerencias por edad y mes; descartarlas por ese mes |
| GET/POST/PUT | `/agronomia/insumos[/:id][/movimientos]` | `AGRO_INSUMOS` | Catálogo, stock, entradas y ajustes |
| GET/POST/PUT | `/agronomia/cursos[/:id][/estudiantes]` | `AGRO_CURSOS` | Cursos del docente e inscritos |
| GET/POST/PUT | `/agronomia/recomendaciones[/:id]` | `AGRO_RECOMENDACIONES` | Reglas de recomendación |
| GET | `/agronomia/mis-tareas` | sesión | Tareas del usuario (también para la app móvil) |
| PATCH | `/agronomia/tareas/:id/estado` | dueño o `AGRO_ACTIVIDADES` | PENDIENTE → EN_PROCESO → FINALIZADA |
| POST | `/agronomia/tareas/:id/insumos` | dueño o `AGRO_ACTIVIDADES` | Registra lo gastado y descuenta el stock |
