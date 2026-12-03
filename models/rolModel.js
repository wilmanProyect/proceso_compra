const db = require('../config/db');

async function listar() {
  const { rows } = await db.query(
    `SELECT r.*, COALESCE((SELECT array_agg(permiso_codigo) FROM rol_permisos WHERE rol_id = r.id), '{}') AS permisos,
            (SELECT COUNT(*)::int FROM usuarios u WHERE u.rol_id = r.id AND u.activo) AS usuarios
     FROM roles r ORDER BY r.id`,
  );
  return rows;
}

async function permisos() {
  const { rows } = await db.query('SELECT * FROM permisos ORDER BY orden');
  return rows;
}

async function guardarPermisos(asignaciones) {
  // asignaciones: { rolId: [permisos] } — el rol ADMIN no se modifica
  await db.transaccion(async (client) => {
    for (const [rolId, lista] of Object.entries(asignaciones)) {
      const { rows } = await client.query('SELECT codigo FROM roles WHERE id=$1', [rolId]);
      if (!rows.length || rows[0].codigo === 'ADMIN') continue;
      await client.query('DELETE FROM rol_permisos WHERE rol_id=$1', [rolId]);
      for (const permiso of lista) {
        await client.query(
          'INSERT INTO rol_permisos (rol_id, permiso_codigo) SELECT $1, codigo FROM permisos WHERE codigo=$2',
          [rolId, permiso],
        );
      }
    }
  });
}

// Código interno a partir del nombre: "Jefe de Almacén" → JEFE_DE_ALMACEN (único)
function codigoDesde(nombre) {
  return nombre.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'ROL';
}

async function porNombre(nombre) {
  const { rows } = await db.query('SELECT * FROM roles WHERE lower(nombre) = lower($1)', [nombre]);
  return rows[0] || null;
}

// Crea un rol personalizado. Si copiarDe es el id de otro rol, empieza con sus mismos permisos.
async function crear(nombre, copiarDe) {
  return db.transaccion(async (client) => {
    const base = codigoDesde(nombre);
    let codigo = base;
    for (let i = 2; ; i += 1) {
      const { rows } = await client.query('SELECT 1 FROM roles WHERE codigo=$1', [codigo]);
      if (!rows.length) break;
      codigo = `${base.slice(0, 36)}_${i}`;
    }
    const { rows: [rol] } = await client.query(
      'INSERT INTO roles (codigo, nombre, personalizado) VALUES ($1,$2,TRUE) RETURNING id',
      [codigo, nombre],
    );
    if (copiarDe) {
      await client.query(
        `INSERT INTO rol_permisos (rol_id, permiso_codigo)
         SELECT $1::int, rp.permiso_codigo FROM rol_permisos rp JOIN roles r ON r.id = rp.rol_id
         WHERE rp.rol_id = $2::int AND r.codigo <> 'ADMIN'
         UNION SELECT $1::int, p.codigo FROM permisos p JOIN roles r ON r.id = $2::int WHERE r.codigo = 'ADMIN'`,
        [rol.id, copiarDe],
      );
    }
    return rol.id;
  });
}

async function obtener(id) {
  const { rows } = await db.query(
    'SELECT r.*, (SELECT COUNT(*)::int FROM usuarios u WHERE u.rol_id = r.id) AS usuarios_total FROM roles r WHERE r.id=$1',
    [id],
  );
  return rows[0] || null;
}

async function eliminar(id) {
  await db.transaccion(async (client) => {
    await client.query('DELETE FROM rol_permisos WHERE rol_id=$1', [id]);
    await client.query('DELETE FROM roles WHERE id=$1 AND personalizado', [id]);
  });
}

module.exports = {
  listar, permisos, guardarPermisos, porNombre, crear, obtener, eliminar,
};
