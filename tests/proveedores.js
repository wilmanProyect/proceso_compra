// Prueba del módulo de proveedores y de formularios electrónicos.
// Uso: BASE=http://localhost:3299 ADMIN_PASSWORD=admin123 node tests/proveedores.js
// ATENCIÓN: crea usuarios, proveedores y procesos de prueba. Úsela solo en una base de pruebas.
const BASE = process.env.BASE || 'http://localhost:3000';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const sufijo = Date.now().toString(36).slice(-4);

class Cliente {
  constructor() { this.cookie = ''; this.csrf = ''; }
  async req(ruta, opts = {}) {
    const r = await fetch(BASE + ruta, { redirect: 'manual', ...opts, headers: { ...(opts.headers || {}), cookie: this.cookie } });
    (r.headers.getSetCookie ? r.headers.getSetCookie() : []).forEach((c) => {
      const kv = c.split(';')[0];
      if (kv.startsWith('pc.sid=')) this.cookie = kv;
    });
    const texto = await r.text();
    const m = texto.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: r.status, location: r.headers.get('location'), texto, tipo: r.headers.get('content-type') };
  }
  get(ruta) { return this.req(ruta); }
  async post(ruta, datos = {}) {
    if (!this.csrf) await this.get('/login');
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(datos)) [].concat(v).forEach((x) => body.append(k, x));
    body.append('_csrf', this.csrf);
    return this.req(ruta, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  }
  postMultipart(ruta, form) { form.append('_csrf', this.csrf); return this.req(ruta, { method: 'POST', body: form }); }
  async login(usuario, password) {
    await this.get('/login');
    const r = await this.post('/login', { usuario, password });
    if (r.status !== 302 || r.location !== '/') throw new Error(`Login falló ${usuario}: ${r.status}`);
    await this.get('/');
  }
}

let fallos = 0;
function ok(cond, msg) { console.log(`${cond ? '✔' : '✘'} ${msg}`); if (!cond) fallos += 1; }
function flash(t) { return [...t.matchAll(/<div class="alert (ok|error)"[^>]*>([^<]+)</g)].map((x) => x[2].trim()).join(' | '); }
function estado(t) { const m = t.match(/<span class="badge (?:pendiente|proceso|cerrado|rechazado)">([^<]+)<\/span>/); return m && m[1]; }
const idDe = (loc) => (loc || '').split('?')[0].split('/').pop();

// criterios c1..c6: valor 1..10 o 'NA'
function evaluacion(notas, extra = {}) {
  const d = { fecha_evaluacion: '2026-11-27', observaciones: 'Prueba', ...extra };
  notas.forEach((n, i) => { d[`criterios[c${i + 1}][nota]`] = String(n); d[`criterios[c${i + 1}][comentario]`] = extra[`com${i + 1}`] || ''; });
  return d;
}

(async () => {
  const admin = new Cliente();
  await admin.login('admin', ADMIN_PASSWORD);
  const unidades = await admin.get('/admin/unidades');
  const idRV = unidades.texto.match(/href="\/admin\/unidades\/(\d+)"[^>]*>[\s\S]{0,400}?Río Verde/)[1];
  const form = await admin.get('/admin/usuarios/nuevo');
  const roles = Object.fromEntries([...form.texto.split('id="rol_id"')[1].split('</select>')[0].matchAll(/<option value="(\d+)"[^>]*>([^<]+)<\/option>/g)].map((m) => [m[2], m[1]]));
  const areasForm = Object.fromEntries([...form.texto.split('id="area_id"')[1].split('</select>')[0].matchAll(/<option value="(\d+)"[^>]*>([^<]+)<\/option>/g)].map((m) => [m[2], m[1]]));
  const areaId = areasForm['Operaciones'];
  const u = {
    compras: 'Responsable de Compras', adm: 'Coordinador Adm. y RRHH', gerente: 'Gerencia General / Financiera', coord: 'Coordinador de Área',
  };
  const c = {};
  for (const [k, rol] of Object.entries(u)) {
    await admin.post('/admin/usuarios/nuevo', { usuario: `p${k}${sufijo}`, nombre: `${k} prov`, cargo: rol, rol_id: roles[rol], password: 'clave12345', area_id: areaId, unidades: [idRV] });
    c[k] = new Cliente();
    await c[k].login(`p${k}${sufijo}`, 'clave12345');
  }

  // ---------- Formularios electrónicos ----------
  let r = await admin.get(`/admin/formularios?unidad=${idRV}`);
  ok(r.texto.includes('RV.FCOM.02.1') && r.texto.includes('EVALUACIÓN Y RE-EVALUACIÓN DE PROVEEDORES'), 'Formularios: incluye RV.FCOM.02.1 (evaluación de proveedores)');
  ok(r.texto.includes('RV.FCOM.02.2') && r.texto.includes('Código repetido'), 'Formularios: incluye RV.FCOM.02.2 y avisa códigos repetidos');
  r = await admin.get(`/admin/formularios?unidad=${idRV}&q=CUADRO`);
  const idForm = r.texto.match(/href="\/admin\/formularios\/(\d+)"/)[1];
  await admin.get(`/admin/formularios/${idForm}`);
  r = await admin.post(`/admin/formularios/${idForm}`, {
    tipo_documento_id: (await admin.get(`/admin/formularios/${idForm}`)).texto.match(/<option value="(\d+)" selected>Formulario/)[1],
    proceso_area: 'Compras', codigo: 'rv.fcom.01.2', version: '2', titulo: 'cuadro comparativo de cotizaciones', fecha: '2026-11-27', estado: 'APROBADO',
  });
  r = await admin.get(`/admin/formularios/${idForm}`);
  ok(/Versión:<\/strong> 1 → 2/.test(r.texto) && r.texto.includes('Administrador del sistema'), 'Formularios: el cambio de versión queda en el historial con usuario');
  ok((await c.coord.get('/admin/formularios')).status === 403, 'Formularios: solo el administrador los gestiona');

  // ---------- Alta de proveedores ----------
  ok((await c.coord.get('/proveedores')).status === 200, 'Coordinador de Área puede ver proveedores');
  ok((await c.coord.post('/proveedores', { razon_social: 'X', clasificacion: 'CRITICO' })).status === 403, 'Coordinador de Área no puede registrar proveedores');
  await c.compras.get('/proveedores/nuevo');
  r = await c.compras.post('/proveedores', { razon_social: `Semillas del Sur ${sufijo}`, nit: `A-${sufijo}`, clasificacion: 'CRITICO', tipo_suministro: 'Insumos agrícolas', contacto: 'Luis' });
  const A = idDe(r.location);
  r = await c.compras.post('/proveedores', { razon_social: `Papelería Centro ${sufijo}`, nit: `B-${sufijo}`, clasificacion: 'NO_CRITICO' });
  const B = idDe(r.location);
  ok(/^\d+$/.test(A) && /^\d+$/.test(B), 'Compras registra dos proveedores');
  r = await c.compras.post('/proveedores', { razon_social: 'Duplicado', nit: `a-${sufijo}`, clasificacion: 'CRITICO' });
  ok(r.location === '/proveedores/nuevo' && /Ya existe un proveedor con el NIT/.test(flash((await c.compras.get('/proveedores/nuevo')).texto)), 'NIT duplicado rechazado');
  r = await c.compras.get(`/proveedores/${A}`);
  ok(r.texto.includes('Nuevo (sin evaluar)') && r.texto.includes('Iniciar evaluación'), 'Ficha: proveedor nuevo sin evaluar');

  // ---------- Evaluación de A (Compras evalúa, Gerencia aprueba) ----------
  r = await c.compras.post(`/proveedores/${A}/evaluaciones`, { unidad_id: idRV });
  const EA = idDe(r.location);
  await c.compras.get(`/proveedores/evaluaciones/${EA}`);
  r = await c.compras.post(`/proveedores/evaluaciones/${EA}`, { ...evaluacion([9, 9, 'NA', 8, 9, 8]), accion: 'enviar' });
  ok(/justifique en comentarios/.test(flash((await c.compras.get(`/proveedores/evaluaciones/${EA}`)).texto)), 'N/A sin justificar bloquea el envío');
  await c.compras.post(`/proveedores/evaluaciones/${EA}`, { ...evaluacion([9, 9, 'NA', 8, 9, 8], { com3: 'No requiere soporte técnico' }), 'acciones[mantener]': 'on', accion: 'enviar' });
  r = await c.compras.get(`/proveedores/evaluaciones/${EA}`);
  ok(r.texto.includes('Por aprobar') && r.texto.includes('8,60'), 'Evaluación enviada: promedio 8,60 (N/A no cuenta)');
  ok((await c.compras.post(`/proveedores/evaluaciones/${EA}/aprobar`, { decision: 'aprobar', meses_reevaluacion: 12 })).status === 403, 'Compras no puede aprobar evaluaciones');
  r = await c.gerente.get('/');
  ok(r.texto.includes(`Aprobar la evaluación de Semillas del Sur ${sufijo}`), 'Gerencia ve la evaluación en Mis tareas');
  await c.gerente.get(`/proveedores/evaluaciones/${EA}`);
  await c.gerente.post(`/proveedores/evaluaciones/${EA}/aprobar`, { decision: 'aprobar', meses_reevaluacion: '12' });
  r = await c.compras.get(`/proveedores/${A}`);
  ok(r.texto.includes('badge cerrado">Aprobado<') && r.texto.includes('Próxima reevaluación: 27/11/2027'), 'Aprobada: proveedor Aprobado, reevaluación en 12 meses');

  // ---------- Evaluación de B (Coord. Adm. evalúa: no puede aprobarse a sí mismo) ----------
  r = await c.adm.post(`/proveedores/${B}/evaluaciones`, { unidad_id: idRV });
  const EB = idDe(r.location);
  await c.adm.get(`/proveedores/evaluaciones/${EB}`);
  await c.adm.post(`/proveedores/evaluaciones/${EB}`, { ...evaluacion([4, 3, 5, 4, 4, 4]), accion: 'enviar' });
  await c.adm.post(`/proveedores/evaluaciones/${EB}/aprobar`, { decision: 'aprobar', meses_reevaluacion: '24' });
  ok(/No puede aprobar una evaluación que usted mismo realizó/.test(flash((await c.adm.get(`/proveedores/evaluaciones/${EB}`)).texto)), 'Nadie aprueba su propia evaluación');
  await c.gerente.get(`/proveedores/evaluaciones/${EB}`);
  await c.gerente.post(`/proveedores/evaluaciones/${EB}/aprobar`, { decision: 'devolver' });
  ok(/observaciones para el evaluador/.test(flash((await c.gerente.get(`/proveedores/evaluaciones/${EB}`)).texto)), 'Devolver exige observaciones');
  await c.gerente.post(`/proveedores/evaluaciones/${EB}/aprobar`, { decision: 'devolver', comentario: 'Revisar criterio 2' });
  ok((await c.adm.get('/')).texto.includes(`Corregir la evaluación de Papelería Centro ${sufijo}`), 'El evaluador ve la evaluación devuelta en Mis tareas');
  await c.adm.get(`/proveedores/evaluaciones/${EB}`);
  await c.adm.post(`/proveedores/evaluaciones/${EB}`, { ...evaluacion([4, 4, 5, 4, 4, 4]), accion: 'enviar' });
  await c.gerente.get(`/proveedores/evaluaciones/${EB}`);
  await c.gerente.post(`/proveedores/evaluaciones/${EB}/aprobar`, { decision: 'aprobar', meses_reevaluacion: '24' });
  r = await c.adm.get(`/proveedores/${B}`);
  ok(r.texto.includes('badge rechazado">No aprobado<') && r.texto.includes('no se puede elegir'), 'Promedio 4,17: No aprobado y no elegible');

  // ---------- Proceso de compra con el registro ----------
  const nuevo = await c.coord.get('/procesos/nuevo');
  const dep = areaId;
  const f = new FormData();
  Object.entries({ unidad_id: idRV, tipo_solicitud: 'COMPRA', area_id: dep }).forEach(([k, v]) => f.append(k, v));
  f.append('items[0][descripcion]', 'Bolsas de semilla'); f.append('items[0][cantidad]', '10'); f.append('items[0][unidad]', 'pza');
  r = await c.coord.postMultipart('/procesos', f);
  const ruta = r.location;
  await c.gerente.get(ruta);
  await c.gerente.post(`${ruta}/aprobar-solicitud`, { decision: 'aprobar' });
  let d = await c.compras.get(ruta);
  const item = d.texto.match(/name="cot\[p1\]\[precio\]\[i(\d+)\]"/)[1];
  ok(d.texto.includes(`Semillas del Sur ${sufijo}`) && !d.texto.includes(`<option value="${B}"`), 'Cuadro: ofrece proveedores aprobados y no los No aprobados');
  await c.compras.post(`${ruta}/cuadro`, { 'cot[p1][proveedor_id]': B, [`cot[p1][precio][i${item}]`]: '50', seleccionada: 'p1', justificacion: 'x', accion: 'guardar' });
  ok(/no se puede elegir/.test(flash((await c.compras.get(ruta)).texto)), 'Elegir un proveedor No aprobado se rechaza');

  // Proveedor registrado pero sin evaluar: no está en la lista; solo como ocasional / de emergencia
  r = await c.compras.post('/proveedores', { razon_social: `Ferretería Nueva ${sufijo}`, nit: `C-${sufijo}`, clasificacion: 'NO_CRITICO' });
  const CN = idDe(r.location);
  d = await c.compras.get(ruta);
  ok(!d.texto.includes(`<option value="${CN}"`), 'Cuadro: un proveedor sin evaluar no aparece en la lista');
  await c.compras.post(`${ruta}/cuadro`, { 'cot[p1][proveedor_id]': CN, [`cot[p1][precio][i${item}]`]: '50', seleccionada: 'p1', justificacion: 'x', accion: 'guardar' });
  ok(/todavía no fue evaluado y aprobado/.test(flash((await c.compras.get(ruta)).texto)), 'Elegir por id un proveedor sin evaluar se rechaza');
  await c.compras.post(`${ruta}/cuadro`, {
    'cot[p1][proveedor_id]': 'ocasional', 'cot[p1][ocasional_nombre]': `Ferretería Nueva ${sufijo}`, 'cot[p1][ocasional_nit]': `C-${sufijo}`,
    [`cot[p1][precio][i${item}]`]: '50', seleccionada: 'p1', justificacion: 'x', accion: 'guardar',
  });
  d = await c.compras.get(ruta);
  ok(!flash(d.texto) || /guardado/.test(flash(d.texto)), 'Como ocasional / de emergencia sí se puede usar');
  ok(d.texto.includes(`<option value="${CN}" selected`) && d.texto.includes('(ocasional / de emergencia)'), 'Queda en el cuadro marcado como ocasional / de emergencia');
  ok((await c.compras.get(`/proveedores/${CN}`)).texto.includes('Usado como proveedor ocasional'), 'La ficha registra que se usó como ocasional');
  await c.compras.post(`${ruta}/cuadro`, { 'cot[p1][proveedor_id]': CN, [`cot[p1][precio][i${item}]`]: '50', seleccionada: 'p1', justificacion: 'x', accion: 'guardar' });
  ok(!/todavía no fue evaluado/.test(flash((await c.compras.get(ruta)).texto)), 'Volver a guardar el cuadro con ese ocasional no da error');

  // Calificación del cuadro: siempre visible, de 1 a 10
  ok(d.texto.includes('Calificación (1 a 10)') && !/<summary[^>]*>Calificación/.test(d.texto) && d.texto.includes('min="1" max="10" step="0.5"'),
    'Cuadro: la calificación está siempre visible (no desplegable) con límite 1 a 10');
  await c.compras.post(`${ruta}/cuadro`, { 'cot[p1][proveedor_id]': A, [`cot[p1][precio][i${item}]`]: '50', 'cot[p1][criterio][c1]': '11', 'cot[p1][criterio][c2]': '0', seleccionada: 'p1', justificacion: 'x', accion: 'enviar' });
  d = await c.compras.get(ruta);
  ok(/debe ser de 1 a 10/.test(flash(d.texto)) && estado(d.texto) === 'En cotización', 'Calificación 11 o 0 se rechaza y no se envía');
  await c.compras.post(`${ruta}/cuadro`, { 'cot[p1][proveedor_id]': A, [`cot[p1][precio][i${item}]`]: '50', 'cot[p1][criterio][c1]': '8.5', 'cot[p1][criterio][c2]': '10', seleccionada: 'p1', justificacion: 'x', accion: 'guardar' });
  d = await c.compras.get(ruta);
  ok(/name="cot\[p1\]\[criterio\]\[c1\]" value="8.5"/.test(d.texto) && /name="cot\[p1\]\[criterio\]\[c2\]" value="10"/.test(d.texto), 'Calificación con medio punto (8,5) y 10 se guardan');
  await c.compras.post(`${ruta}/cuadro`, { 'cot[p1][proveedor_id]': A, [`cot[p1][precio][i${item}]`]: '50', seleccionada: 'p1', justificacion: 'Proveedor aprobado', accion: 'enviar' });
  await c.gerente.get(ruta);
  await c.gerente.post(`${ruta}/aprobar-cuadro`, { decision: 'aprobar' });
  await c.compras.get(ruta);
  await c.compras.post(`${ruta}/recepcion`, {
    rec_fecha: '2026-11-27', rec_tipo_bien: 'CONSUMO', [`it[i${item}][cantidad]`]: '10', [`it[i${item}][estado]`]: 'Rechazado',
    [`it[i${item}][observaciones]`]: 'Bolsas rotas', [`it[i${item}][faltante]`]: 'NO_ENTREGA',
    [`it[i${item}][faltante_motivo]`]: 'El proveedor no repone', accion: 'enviar', paso: '4',
  });
  r = await c.compras.get(`/proveedores/${A}`);
  ok(r.texto.includes('Rechazado en recepción') && r.texto.includes('Bolsas rotas'), 'Recepción con ítem rechazado genera una incidencia en la ficha');
  ok(r.texto.includes('Adjudicado'), 'La ficha muestra las compras en las que participó');
  const imp = await c.coord.get(`${ruta}/imprimir/cuadro`);
  ok(imp.texto.includes('Versión: 2') && imp.texto.includes('CUADRO COMPARATIVO DE COTIZACIONES'), 'El encabezado impreso usa la versión del módulo de formularios');

  // Proveedor ocasional / de emergencia
  const f2 = new FormData();
  Object.entries({ unidad_id: idRV, tipo_solicitud: 'SERVICIO', area_id: dep }).forEach(([k, v]) => f2.append(k, v));
  f2.append('items[0][descripcion]', 'Reparación urgente'); f2.append('items[0][cantidad]', '1');
  r = await c.coord.postMultipart('/procesos', f2);
  const ruta2 = r.location;
  await c.gerente.get(ruta2);
  await c.gerente.post(`${ruta2}/aprobar-solicitud`, { decision: 'aprobar' });
  d = await c.compras.get(ruta2);
  const item2 = d.texto.match(/name="cot\[p1\]\[precio\]\[i(\d+)\]"/)[1];
  await c.compras.post(`${ruta2}/cuadro`, {
    'cot[p1][proveedor_id]': 'ocasional', 'cot[p1][ocasional_nombre]': `Taller Urgente ${sufijo}`, 'cot[p1][ocasional_nit]': `O-${sufijo}`,
    [`cot[p1][precio][i${item2}]`]: '300', seleccionada: 'p1', justificacion: 'Emergencia', accion: 'guardar',
  });
  r = await c.compras.get(`/proveedores?q=Taller%20Urgente%20${sufijo}`);
  ok(r.texto.includes('Ocasional') && r.texto.includes('Nuevo (sin evaluar)'), 'Proveedor ocasional: se registra como Nuevo y marcado como ocasional');

  // ---------- Estado y reevaluación (solo Gerencia / Administración) ----------
  ok((await c.compras.post(`/proveedores/${A}/estado`, { estado: 'SUSPENDIDO', motivo: 'x' })).status === 403, 'Compras no puede suspender');
  await c.gerente.get(`/proveedores/${A}`);
  await c.gerente.post(`/proveedores/${A}/estado`, { estado: 'SUSPENDIDO', motivo: 'Reclamos recurrentes' });
  ok((await c.gerente.get(`/proveedores/${A}`)).texto.includes('badge rechazado">Suspendido<'), 'Gerencia suspende al proveedor');
  await c.gerente.post(`/proveedores/${A}/estado`, { estado: 'REACTIVAR', motivo: 'Corrigió' });
  ok((await c.gerente.get(`/proveedores/${A}`)).texto.includes('badge cerrado">Aprobado<'), 'Reactivar vuelve al resultado de su última evaluación');
  await c.gerente.post(`/proveedores/${A}/reevaluacion`, { proxima_reevaluacion: '2020-01-01', motivo: 'Adelantar' });
  ok((await c.compras.get('/')).texto.includes(`Reevaluar a Semillas del Sur ${sufijo}`), 'Reevaluación vencida aparece en Mis tareas de Compras');

  // ---------- Documentos e impresión ----------
  await c.compras.get(`/proveedores/${A}`);
  const fd = new FormData();
  fd.append('tipo_doc', 'Registro tributario (NIT)');
  fd.append('archivos', new Blob(['%PDF-1.4 nit'], { type: 'application/pdf' }), 'NIT proveedor.pdf');
  await c.compras.postMultipart(`/proveedores/${A}/adjuntos`, fd);
  r = await c.compras.get(`/proveedores/${A}`);
  const adj = (r.texto.match(/href="\/proveedores\/adjuntos\/(\d+)/) || [])[1];
  ok(r.texto.includes('NIT proveedor.pdf') && (await c.coord.get(`/proveedores/adjuntos/${adj}`)).status === 200, 'Documento de respaldo adjuntado y descargable');
  r = await c.coord.get(`/proveedores/evaluaciones/${EA}/imprimir`);
  ok(r.status === 200 && r.texto.includes('RV.FCOM.02.1') && r.texto.includes('PROMEDIO FINAL OBTENIDO') && r.texto.includes('Aprobado en el sistema'), 'Imprimir evaluación (RV.FCOM.02.1) con firmas del sistema');
  r = await c.coord.get(`/proveedores/listado/imprimir?unidad=${idRV}`);
  ok(r.texto.includes('RV.FCOM.02.2') && r.texto.includes(`Semillas del Sur ${sufijo}`) && r.texto.includes(`Papelería Centro ${sufijo}`), 'Imprimir Listado de Proveedores Aprobados');
  // fetch().text() descarta el BOM: se revisan los bytes
  const csv = await fetch(`${BASE}/proveedores/listado.csv`, { headers: { cookie: c.coord.cookie } });
  const bytes = Buffer.from(await csv.arrayBuffer());
  ok(/text\/csv/.test(csv.headers.get('content-type')) && bytes.slice(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
    && bytes.toString('utf8').includes(`Semillas del Sur ${sufijo}`), 'Exportar el listado a Excel (CSV con BOM)');

  // ---------- Nuevos roles ----------
  ok((await admin.get('/admin/roles')).texto.includes('href="/admin/roles/nuevo"'), 'Roles: botón "Nuevo rol"');
  ok((await c.compras.get('/admin/roles/nuevo')).status === 403, 'Solo el administrador crea roles');
  await admin.get('/admin/roles/nuevo');
  r = await admin.post('/admin/roles/nuevo', { nombre: `Jefe de Almacén ${sufijo}`, copiar_de: roles['Responsable de Compras'] });
  ok(r.location === '/admin/roles', 'Crear rol nuevo');
  r = await admin.get('/admin/roles');
  const idRol = (r.texto.match(new RegExp(`id="eliminar-rol-(\\d+)"`)) || [])[1];
  ok(r.texto.includes(`Jefe de Almacén ${sufijo}`) && new RegExp(`name="permisos\\[r${idRol}\\]" value="cotizacion.gestionar"[^>]*checked`).test(r.texto),
    'El rol nuevo aparece en la matriz con los permisos copiados');
  ok((await admin.get('/admin/usuarios/nuevo')).texto.includes(`Jefe de Almacén ${sufijo}</option>`), 'El rol nuevo se puede asignar a usuarios');
  ok((await admin.post('/admin/roles/nuevo', { nombre: `jefe de almacén ${sufijo}` })).status === 422, 'No se repite el nombre de un rol');
  await admin.post('/admin/usuarios/nuevo', { usuario: `alm${sufijo}`, nombre: 'Almacén', cargo: 'Jefe', rol_id: idRol, password: 'clave12345', area_id: areaId, unidades: [idRV] });
  await admin.post(`/admin/roles/${idRol}/eliminar`, {});
  ok(/tiene 1 usuario/.test(flash((await admin.get('/admin/roles')).texto)), 'Un rol con usuarios no se puede eliminar');
  await admin.post(`/admin/roles/${roles['Responsable de Compras']}/eliminar`, {});
  ok(/del sistema no se pueden eliminar/.test(flash((await admin.get('/admin/roles')).texto)), 'Los roles del sistema no se pueden eliminar');
  await admin.post('/admin/roles/nuevo', { nombre: `Temporal ${sufijo}` });
  const idTemp = ((await admin.get('/admin/roles')).texto.match(/id="eliminar-rol-(\d+)"[^]*id="eliminar-rol-(\d+)"/) || [])[2];
  await admin.post(`/admin/roles/${idTemp}/eliminar`, {});
  r = await admin.get('/admin/roles');
  ok(idTemp && !r.texto.includes(`id="eliminar-rol-${idTemp}"`) && /eliminado/.test(flash(r.texto)), 'Un rol creado y sin usuarios se puede eliminar');

  // ---------- Encabezados congelados en documentos terminados ----------
  // Se modifican el formulario del cuadro (versión 2 → 3), el de evaluación y los datos de la unidad.
  async function editarFormulario(q, cambios) {
    const lista = await admin.get(`/admin/formularios?unidad=${idRV}&q=${encodeURIComponent(q)}`);
    const id = lista.texto.match(/href="\/admin\/formularios\/(\d+)"/)[1];
    const fm = (await admin.get(`/admin/formularios/${id}`)).texto;
    const valor = (n) => (fm.match(new RegExp(`name="${n}" value="([^"]*)"`)) || [])[1] || '';
    await admin.post(`/admin/formularios/${id}`, {
      tipo_documento_id: fm.match(/<option value="(\d+)" selected>/)[1], proceso_area: valor('proceso_area'), codigo: valor('codigo'),
      version: valor('version'), titulo: valor('titulo'), fecha: valor('fecha'), estado: 'APROBADO', ...cambios,
    });
  }
  const evAntes = (await c.coord.get(`/proveedores/evaluaciones/${EA}/imprimir`)).texto.match(/Versión: ([^<]*)</)[1];
  await editarFormulario('CUADRO COMPARATIVO', { version: '3', titulo: 'cuadro comparativo modificado' });
  await editarFormulario('FCOM.02.1', { version: '7' });
  const fu = new FormData();
  Object.entries({ nombre: 'Río Verde', razon_social: 'RAZON SOCIAL MODIFICADA', codigo_revision: 'RV.99.999', activo: 'on' }).forEach(([k, v]) => fu.append(k, v));
  await admin.get(`/admin/unidades/${idRV}`);
  await admin.postMultipart(`/admin/unidades/${idRV}`, fu);

  r = await c.coord.get(`${ruta}/imprimir/cuadro`);
  ok(r.texto.includes('Versión: 2') && r.texto.includes('CUADRO COMPARATIVO DE COTIZACIONES') && !r.texto.includes('MODIFICADO')
    && !r.texto.includes('RV.99.999'), 'Cuadro aprobado: conserva el encabezado y los datos de la unidad con que se terminó');
  r = await c.coord.get(`${ruta}/imprimir/solicitud`);
  ok(!r.texto.includes('RAZON SOCIAL MODIFICADA') && !r.texto.includes('RV.99.999'), 'Solicitud enviada: conserva razón social y código de revisión');
  r = await c.coord.get(`${ruta2}/imprimir/cuadro`);
  ok(r.texto.includes('Versión: 3') && r.texto.includes('CUADRO COMPARATIVO MODIFICADO') && r.texto.includes('RV.99.999'),
    'Cuadro en curso: toma el encabezado vigente');
  r = await c.coord.get(`/proveedores/evaluaciones/${EA}/imprimir`);
  ok(r.texto.includes(`Versión: ${evAntes}<`) && !r.texto.includes('Versión: 7') && !r.texto.includes('RV.99.999'),
    'Evaluación aprobada: conserva su encabezado');
  r = await c.coord.get(ruta);
  ok(r.status === 200, 'El proceso terminado se sigue abriendo');

  console.log(fallos ? `\n${fallos} FALLO(S)` : '\nTODO OK');
  process.exit(fallos ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
