// Formularios electrónicos: registro de todos los documentos y de los datos de su encabezado
// (código, versión, título y fecha). Cada cambio queda en el historial con usuario y fecha.
const db = require('../config/db');

const CAMPOS = ['tipo_documento_id', 'proceso_area', 'codigo', 'version', 'titulo', 'fecha', 'estado'];

// Formularios que usa el sistema en una unidad: { CLAVE: { codigo, version, fecha, titulo, ... } }
async function porUnidad(unidadId, client = db) {
  const { rows } = await client.query(
    'SELECT id, clave, codigo, version, titulo, fecha, estado FROM formularios WHERE unidad_id=$1 AND clave IS NOT NULL',
    [unidadId],
  );
  return Object.fromEntries(rows.map((f) => [f.clave, { ...f, revision: f.version }]));
}

async function listar(filtros = {}) {
  const params = [];
  const cond = ['TRUE'];
  if (filtros.unidad) { params.push(filtros.unidad); cond.push(`f.unidad_id = $${params.length}`); }
  if (filtros.tipo) { params.push(filtros.tipo); cond.push(`f.tipo_documento_id = $${params.length}`); }
  if (filtros.estado) { params.push(filtros.estado); cond.push(`f.estado = $${params.length}`); }
  if (filtros.q) {
    params.push(`%${filtros.q}%`);
    cond.push(`(f.codigo ILIKE $${params.length} OR f.titulo ILIKE $${params.length} OR f.proceso_area ILIKE $${params.length})`);
  }
  const { rows } = await db.query(
    `SELECT f.*, u.sigla, u.nombre AS unidad_nombre, t.nombre AS tipo_nombre,
            h.usuario_nombre AS ultimo_usuario, h.fecha AS ultimo_cambio,
            (SELECT COUNT(*)::int FROM formularios x WHERE x.unidad_id = f.unidad_id AND lower(x.codigo) = lower(f.codigo)) AS repetidos
     FROM formularios f
     JOIN unidades_negocio u ON u.id = f.unidad_id
     LEFT JOIN tipos_documento t ON t.id = f.tipo_documento_id
     LEFT JOIN LATERAL (SELECT usuario_nombre, fecha FROM formularios_historial WHERE formulario_id = f.id ORDER BY fecha DESC, id DESC LIMIT 1) h ON TRUE
     WHERE ${cond.join(' AND ')}
     ORDER BY u.id, f.codigo, f.id`,
    params,
  );
  return rows;
}

async function obtener(id) {
  const { rows } = await db.query(
    `SELECT f.*, u.sigla, u.nombre AS unidad_nombre FROM formularios f JOIN unidades_negocio u ON u.id = f.unidad_id WHERE f.id=$1`,
    [id],
  );
  return rows[0] || null;
}

async function historial(id) {
  const { rows } = await db.query('SELECT * FROM formularios_historial WHERE formulario_id=$1 ORDER BY fecha DESC, id DESC', [id]);
  return rows;
}

// Guarda y registra en el historial solo los campos que cambiaron
async function guardar(datos, id, usuario) {
  return db.transaccion(async (c) => {
    if (!id) {
      const { rows } = await c.query(
        `INSERT INTO formularios (unidad_id, tipo_documento_id, proceso_area, codigo, version, titulo, fecha, estado, actualizado_por)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [datos.unidad_id, datos.tipo_documento_id, datos.proceso_area, datos.codigo, datos.version, datos.titulo,
          datos.fecha, datos.estado, usuario.id],
      );
      await c.query(
        'INSERT INTO formularios_historial (formulario_id, usuario_id, usuario_nombre, accion) VALUES ($1,$2,$3,$4)',
        [rows[0].id, usuario.id, usuario.nombre, 'CREADO'],
      );
      return rows[0].id;
    }
    const { rows: [antes] } = await c.query('SELECT * FROM formularios WHERE id=$1 FOR UPDATE', [id]);
    const cambios = {};
    CAMPOS.forEach((campo) => {
      const a = antes[campo] === null || antes[campo] === undefined ? '' : String(antes[campo]);
      const d = datos[campo] === null || datos[campo] === undefined ? '' : String(datos[campo]);
      if (a !== d) cambios[campo] = [a, d];
    });
    if (!Object.keys(cambios).length) return id;
    await c.query(
      `UPDATE formularios SET tipo_documento_id=$1, proceso_area=$2, codigo=$3, version=$4, titulo=$5, fecha=$6, estado=$7,
         actualizado_por=$8, actualizado_en=NOW() WHERE id=$9`,
      [datos.tipo_documento_id, datos.proceso_area, datos.codigo, datos.version, datos.titulo, datos.fecha, datos.estado, usuario.id, id],
    );
    await c.query(
      'INSERT INTO formularios_historial (formulario_id, usuario_id, usuario_nombre, accion, cambios) VALUES ($1,$2,$3,$4,$5)',
      [id, usuario.id, usuario.nombre, 'MODIFICADO', JSON.stringify(cambios)],
    );
    return id;
  });
}

async function tiposDocumento({ soloActivos = false } = {}) {
  const { rows } = await db.query(`SELECT * FROM tipos_documento ${soloActivos ? 'WHERE activo' : ''} ORDER BY nombre`);
  return rows;
}

async function agregarTipo(nombre) {
  await db.query('INSERT INTO tipos_documento (nombre) VALUES ($1) ON CONFLICT (nombre) DO UPDATE SET activo = TRUE', [nombre]);
}

async function cambiarTipo(id, activo) {
  await db.query('UPDATE tipos_documento SET activo=$1 WHERE id=$2', [activo, id]);
}

// ---- Encabezados congelados ----
// Copia del encabezado vigente (formulario f + unidad u) que se guarda cuando un documento se termina.
const SQL_ENCABEZADO = `jsonb_build_object(
  'form', jsonb_build_object('codigo', f.codigo, 'version', f.version, 'revision', f.version,
    'fecha', to_char(f.fecha, 'YYYY-MM-DD'), 'titulo', f.titulo, 'estado', f.estado),
  'unidad', jsonb_build_object('unidad_nombre', u.nombre, 'sigla', u.sigla, 'razon_social', u.razon_social,
    'unidad_nit', u.nit, 'unidad_direccion', u.direccion, 'unidad_telefono', u.telefono, 'logo', u.logo,
    'codigo_revision', u.codigo_revision, 'notas_oc', u.notas_oc))`;

// Congela el encabezado de un documento de un proceso. Si ya estaba congelado no lo toca.
async function congelarDocumento(client, procesoId, clave) {
  await client.query(
    `INSERT INTO proceso_encabezados (proceso_id, documento, datos)
     SELECT p.id, $2::varchar, ${SQL_ENCABEZADO}
     FROM procesos p JOIN unidades_negocio u ON u.id = p.unidad_id
     LEFT JOIN formularios f ON f.unidad_id = p.unidad_id AND f.clave = $2::varchar
     WHERE p.id = $1
     ON CONFLICT DO NOTHING`,
    [procesoId, clave],
  );
}

// Encabezado vigente de un documento del proceso (para guardarlo en documentos que se repiten, como cada recepción)
async function encabezadoVigente(client, procesoId, clave) {
  const { rows } = await client.query(
    `SELECT ${SQL_ENCABEZADO} AS datos
     FROM procesos p JOIN unidades_negocio u ON u.id = p.unidad_id
     LEFT JOIN formularios f ON f.unidad_id = p.unidad_id AND f.clave = $2::varchar
     WHERE p.id = $1`,
    [procesoId, clave],
  );
  return rows[0] ? rows[0].datos : null;
}

// Congela el encabezado de una evaluación de proveedor (al aprobarse). Si ya estaba congelado no lo toca.
async function congelarEvaluacion(client, evaluacionId) {
  await client.query(
    `UPDATE proveedor_evaluaciones e SET encabezado = ${SQL_ENCABEZADO}
     FROM unidades_negocio u LEFT JOIN formularios f ON f.unidad_id = u.id AND f.clave = 'EVAL_PROVEEDOR'
     WHERE e.id = $1 AND u.id = e.unidad_id AND e.encabezado IS NULL`,
    [evaluacionId],
  );
}

// Congela los documentos ya terminados que todavía no tienen encabezado guardado (idempotente).
async function congelarTerminados(client) {
  const docs = await client.query(
    `INSERT INTO proceso_encabezados (proceso_id, documento, datos)
     SELECT p.id, d.doc, ${SQL_ENCABEZADO}
     FROM procesos p
     JOIN unidades_negocio u ON u.id = p.unidad_id
     CROSS JOIN LATERAL (VALUES
       (CASE WHEN p.tipo_solicitud = 'EQUIPO_TECNOLOGICO' THEN 'ACTA_TECNOLOGICO' ELSE 'SOLICITUD' END, TRUE),
       ('CUADRO', p.estado IN ('OC_EN_PREPARACION', 'OC_POR_AUTORIZAR', 'EN_SEGUIMIENTO', 'EN_ALMACEN', 'CERRADO')
                  AND EXISTS (SELECT 1 FROM cotizaciones c WHERE c.proceso_id = p.id)),
       ('ORDEN_COMPRA', p.estado IN ('EN_SEGUIMIENTO', 'EN_ALMACEN', 'CERRADO') AND p.oc_numero IS NOT NULL),
       ('RECEPCION', p.estado IN ('EN_ALMACEN', 'CERRADO') AND p.rec_fecha IS NOT NULL),
       ('NOTA_ENTREGA', p.estado = 'CERRADO' AND p.ne_numero IS NOT NULL)
     ) AS d(doc, terminado)
     LEFT JOIN formularios f ON f.unidad_id = p.unidad_id AND f.clave = d.doc
     WHERE d.terminado
     ON CONFLICT DO NOTHING`,
  );
  const evals = await client.query(
    `UPDATE proveedor_evaluaciones e SET encabezado = ${SQL_ENCABEZADO}
     FROM unidades_negocio u LEFT JOIN formularios f ON f.unidad_id = u.id AND f.clave = 'EVAL_PROVEEDOR'
     WHERE u.id = e.unidad_id AND e.estado = 'APROBADA' AND e.encabezado IS NULL`,
  );
  return { documentos: docs.rowCount, evaluaciones: evals.rowCount };
}

async function encabezadosProceso(procesoId, client = db) {
  const { rows } = await client.query('SELECT documento, datos FROM proceso_encabezados WHERE proceso_id=$1', [procesoId]);
  return Object.fromEntries(rows.map((r) => [r.documento, r.datos]));
}

module.exports = {
  congelarDocumento, encabezadoVigente, congelarEvaluacion, congelarTerminados, encabezadosProceso,
  porUnidad, listar, obtener, historial, guardar, tiposDocumento, agregarTipo, cambiarTipo,
};
