const db = require('../config/db');

// Áreas del personal: catálogo común a todas las unidades de negocio.
async function listar({ soloActivas = false } = {}) {
  const { rows } = await db.query(
    `SELECT a.*, (SELECT COUNT(*)::int FROM usuarios u WHERE u.area_id = a.id AND u.activo) AS usuarios_total
     FROM areas a ${soloActivas ? 'WHERE a.activo' : ''}
     ORDER BY a.activo DESC, a.nombre`,
  );
  return rows;
}

async function obtener(id) {
  const { rows } = await db.query('SELECT * FROM areas WHERE id = $1', [Number(id) || 0]);
  return rows[0] || null;
}

async function porNombre(nombre) {
  const { rows } = await db.query('SELECT * FROM areas WHERE lower(nombre) = lower($1)', [nombre]);
  return rows[0] || null;
}

async function crear(nombre) {
  const { rows } = await db.query('INSERT INTO areas (nombre) VALUES ($1) RETURNING id', [nombre]);
  return rows[0].id;
}

async function guardar(id, nombre, activo) {
  await db.query('UPDATE areas SET nombre = $1, activo = $2 WHERE id = $3', [nombre, activo, id]);
}

module.exports = { listar, obtener, porNombre, crear, guardar };
