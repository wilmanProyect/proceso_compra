const bcrypt = require('bcryptjs');
const usuarioModel = require('../models/usuarioModel');
const dispositivoModel = require('../models/dispositivoModel');
const rolModel = require('../models/rolModel');
const unidadModel = require('../models/unidadModel');
const areaModel = require('../models/areaModel');
const { texto, bool, lista } = require('../utils/entrada');

// ===================== Usuarios =====================
async function usuarios(req, res, next) {
  try {
    res.render('admin/usuarios', { title: 'Usuarios', lista: await usuarioModel.listar() });
  } catch (error) { next(error); }
}

async function formularioUsuario(req, res, next) {
  try {
    const registro = req.params.id ? await usuarioModel.obtener(req.params.id) : null;
    if (req.params.id && !registro) return next();
    return res.render('admin/usuario-form', {
      title: registro ? 'Editar usuario' : 'Nuevo usuario',
      registro: registro || { activo: true, unidades: [] },
      roles: await rolModel.listar(),
      areas: await areaModel.listar(),
      unidades: await unidadModel.listar(),
    });
  } catch (error) { return next(error); }
}

async function guardarUsuario(req, res, next) {
  const id = req.params.id || null;
  try {
    const datos = {
      usuario: texto(req.body.usuario, 60).toLowerCase(),
      nombre: texto(req.body.nombre, 150),
      cargo: texto(req.body.cargo, 120),
      email: texto(req.body.email, 150),
      rol_id: Number(req.body.rol_id) || null,
      area_id: Number(req.body.area_id) || null,
      activo: id ? bool(req.body.activo) : true,
      unidades: lista(req.body.unidades).map(Number).filter(Boolean),
    };
    const password = texto(req.body.password, 200);
    const errores = [];
    if (!/^[a-z0-9._-]{3,60}$/.test(datos.usuario)) errores.push('El usuario debe tener 3 o más caracteres (letras, números, punto, guion).');
    if (!datos.nombre) errores.push('El nombre es obligatorio.');
    if (!datos.rol_id) errores.push('Seleccione un rol.');
    const area = datos.area_id ? await areaModel.obtener(datos.area_id) : null;
    const anterior = id ? await usuarioModel.obtener(id) : null;
    if (!area) errores.push('Seleccione el área a la que pertenece.');
    else if (!area.activo && (!anterior || anterior.area_id !== area.id)) errores.push(`El área "${area.nombre}" está desactivada.`);
    if (!id && password.length < 8) errores.push('La contraseña debe tener al menos 8 caracteres.');
    if (id && password && password.length < 8) errores.push('La nueva contraseña debe tener al menos 8 caracteres.');
    if (id && String(id) === String(req.usuario.id) && !datos.activo) errores.push('No puede desactivar su propio usuario.');
    const existente = await usuarioModel.obtenerPorUsuario(datos.usuario);
    if (existente && String(existente.id) !== String(id)) errores.push('Ese nombre de usuario ya existe.');

    if (errores.length) {
      errores.forEach((e) => req.flash('error', e));
      return res.redirect(id ? `/admin/usuarios/${id}` : '/admin/usuarios/nuevo');
    }
    if (password) datos.password_hash = await bcrypt.hash(password, 10);
    await usuarioModel.guardar(datos, id);
    // Desactivar o cambiar la contraseña cierra la sesión de la app móvil en todos sus teléfonos
    if (id && (!datos.activo || password)) await dispositivoModel.revocarUsuario(id);
    req.flash('ok', 'Usuario guardado.');
    return res.redirect('/admin/usuarios');
  } catch (error) { return next(error); }
}

// ===================== Roles y permisos =====================
async function roles(req, res, next) {
  try {
    res.render('admin/roles', { title: 'Roles y permisos', roles: await rolModel.listar(), permisos: await rolModel.permisos() });
  } catch (error) { next(error); }
}

async function guardarRoles(req, res, next) {
  try {
    const todos = await rolModel.listar();
    const asignaciones = {};
    const enviados = req.body.permisos || {};
    todos.forEach((r) => { asignaciones[r.id] = lista(enviados[`r${r.id}`]).map((p) => texto(p, 60)); });
    await rolModel.guardarPermisos(asignaciones);
    req.flash('ok', 'Permisos actualizados.');
    res.redirect('/admin/roles');
  } catch (error) { next(error); }
}

async function nuevoRol(req, res, next) {
  try {
    res.render('admin/rol-form', { title: 'Nuevo rol', roles: await rolModel.listar(), datos: {}, errores: [] });
  } catch (error) { next(error); }
}

async function crearRol(req, res, next) {
  try {
    const nombre = texto(req.body.nombre, 100);
    const roles = await rolModel.listar();
    const copiarDe = Number(req.body.copiar_de) || null;
    const errores = [];
    if (!nombre) errores.push('Escriba el nombre del rol.');
    else if (await rolModel.porNombre(nombre)) errores.push(`Ya existe un rol llamado "${nombre}".`);
    if (copiarDe && !roles.some((r) => r.id === copiarDe)) errores.push('El rol del que quiere copiar los permisos no existe.');
    if (errores.length) {
      return res.status(422).render('admin/rol-form', { title: 'Nuevo rol', roles, datos: req.body, errores });
    }
    await rolModel.crear(nombre, copiarDe);
    req.flash('ok', `Rol "${nombre}" creado. Marque sus permisos en la columna nueva y guarde.`);
    return res.redirect('/admin/roles');
  } catch (error) { return next(error); }
}

async function eliminarRol(req, res, next) {
  try {
    const rol = await rolModel.obtener(Number(req.params.id) || 0);
    if (!rol) return next();
    if (!rol.personalizado) req.flash('error', 'Los roles del sistema no se pueden eliminar.');
    else if (rol.usuarios_total) req.flash('error', `No se puede eliminar "${rol.nombre}": tiene ${rol.usuarios_total} usuario(s). Cámbielos de rol primero.`);
    else {
      await rolModel.eliminar(rol.id);
      req.flash('ok', `Rol "${rol.nombre}" eliminado.`);
    }
    return res.redirect('/admin/roles');
  } catch (error) { return next(error); }
}

// ===================== Unidades de negocio =====================
async function unidades(req, res, next) {
  try {
    res.render('admin/unidades', { title: 'Unidades de negocio', lista: await unidadModel.listar() });
  } catch (error) { next(error); }
}

async function formularioUnidad(req, res, next) {
  try {
    const unidad = await unidadModel.obtener(req.params.id);
    if (!unidad) return next();
    return res.render('admin/unidad-form', {
      title: `Unidad: ${unidad.nombre}`,
      unidad,
    });
  } catch (error) { return next(error); }
}

async function guardarUnidad(req, res, next) {
  try {
    const unidad = await unidadModel.obtener(req.params.id);
    if (!unidad) return next();
    const b = req.body;
    const color = texto(b.color, 10);
    const datos = {
      nombre: texto(b.nombre, 120) || unidad.nombre,
      razon_social: texto(b.razon_social, 200),
      nit: texto(b.nit, 40),
      direccion: texto(b.direccion, 250),
      telefono: texto(b.telefono, 60),
      codigo_revision: texto(b.codigo_revision, 40),
      lugar_entrega: texto(b.lugar_entrega, 250),
      lugar_cobranza: texto(b.lugar_cobranza, 250),
      datos_factura: texto(b.datos_factura, 2000),
      notas_oc: texto(b.notas_oc, 4000),
      color: /^#[0-9a-fA-F]{6}$/.test(color) ? color : unidad.color,
      activo: bool(b.activo),
    };
    const logo = req.file ? `logos/${req.file.filename}` : null;
    await unidadModel.guardar(unidad.id, datos, logo);
    req.flash('ok', 'Unidad de negocio actualizada.');
    return res.redirect(`/admin/unidades/${unidad.id}`);
  } catch (error) { return next(error); }
}

// ===================== Áreas del personal =====================
async function areas(req, res, next) {
  try {
    res.render('admin/areas', { title: 'Áreas', lista: await areaModel.listar() });
  } catch (error) { next(error); }
}

async function crearArea(req, res, next) {
  try {
    const nombre = texto(req.body.nombre, 120);
    if (!nombre) req.flash('error', 'Escriba el nombre del área.');
    else if (await areaModel.porNombre(nombre)) req.flash('error', `Ya existe el área "${nombre}".`);
    else {
      await areaModel.crear(nombre);
      req.flash('ok', `Área "${nombre}" creada.`);
    }
    res.redirect('/admin/areas');
  } catch (error) { next(error); }
}

async function guardarArea(req, res, next) {
  try {
    const area = await areaModel.obtener(req.params.id);
    if (!area) return next();
    const nombre = texto(req.body.nombre, 120) || area.nombre;
    const activo = req.body.activo === undefined ? area.activo : bool(req.body.activo);
    const otra = await areaModel.porNombre(nombre);
    if (otra && otra.id !== area.id) req.flash('error', `Ya existe el área "${nombre}".`);
    else {
      await areaModel.guardar(area.id, nombre, activo);
      req.flash('ok', activo === area.activo ? `Área "${nombre}" guardada.` : `Área "${nombre}" ${activo ? 'activada' : 'desactivada'}.`);
    }
    return res.redirect('/admin/areas');
  } catch (error) { return next(error); }
}

module.exports = {
  usuarios, formularioUsuario, guardarUsuario, roles, guardarRoles, nuevoRol, crearRol, eliminarRol,
  unidades, formularioUnidad, guardarUnidad, areas, crearArea, guardarArea,
};
