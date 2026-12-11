// Prueba de recepciones parciales y solicitud de faltantes (requiere la app corriendo y el usuario admin inicial).
// Uso: BASE=http://localhost:3100 ADMIN_PASSWORD=admin123 node tests/faltantes.js
// ATENCIÓN: crea usuarios y procesos de prueba. Úsela solo en una base de pruebas.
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
    return { status: r.status, location: r.headers.get('location'), texto };
  }
  get(ruta) { return this.req(ruta); }
  async post(ruta, datos = {}) {
    if (!this.csrf) await this.get('/login');
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(datos)) [].concat(v).forEach((x) => body.append(k, x));
    body.append('_csrf', this.csrf);
    return this.req(ruta, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  }
  postMultipart(ruta, form) {
    form.append('_csrf', this.csrf);
    return this.req(ruta, { method: 'POST', body: form });
  }
  async login(usuario, password) {
    await this.get('/login');
    const r = await this.post('/login', { usuario, password });
    if (r.status !== 302 || r.location !== '/') throw new Error(`Login falló ${usuario}: ${r.status}`);
    await this.get('/');
  }
}

let fallos = 0;
function ok(cond, msg, extra) { console.log(`${cond ? '✔' : '✘'} ${msg}`); if (!cond) { fallos += 1; if (extra) console.log('   ', extra); } }
function flash(texto) { return [...texto.matchAll(/<div class="alert (ok|error)"[^>]*>([^<]+)</g)].map((x) => `[${x[1]}] ${x[2].trim()}`).join(' | '); }
function estado(texto) { const m = texto.match(/<span class="badge (?:pendiente|proceso|cerrado|rechazado)">([^<]+)<\/span>/); return m && m[1]; }
function codigo(texto) { return (texto.match(/<h1[^>]*>(RV-REQ-\d+)/) || [])[1]; }
function idsItems(texto, patron) { return [...texto.matchAll(patron)].map((m) => m[1]); }

(async () => {
  const admin = new Cliente();
  await admin.login('admin', ADMIN_PASSWORD);
  const unidades = await admin.get('/admin/unidades');
  const idRV = unidades.texto.match(/href="\/admin\/unidades\/(\d+)"[^>]*>[\s\S]{0,400}?Río Verde/)[1];
  const form = await admin.get('/admin/usuarios/nuevo');
  const roles = Object.fromEntries([...form.texto.split('id="rol_id"')[1].split('</select>')[0].matchAll(/<option value="(\d+)"[^>]*>([^<]+)<\/option>/g)].map((m) => [m[2], m[1]]));
  const areaId = (form.texto.split('id="area_id"')[1].match(/<option value="(\d+)"/) || [])[1];

  const usuarios = { gerente: 'Gerencia General / Financiera', coord: 'Coordinador de Área', compras: 'Responsable de Compras', adm: 'Coordinador Adm. y RRHH' };
  const c = {};
  for (const [u, rol] of Object.entries(usuarios)) {
    await admin.post('/admin/usuarios/nuevo', {
      usuario: `f${u}${sufijo}`, nombre: `${u} faltantes`, cargo: rol, rol_id: roles[rol], password: 'clave12345', area_id: areaId, unidades: [idRV],
    });
    c[u] = new Cliente();
    await c[u].login(`f${u}${sufijo}`, 'clave12345');
  }

  // Solicitud → aprobación → cuadro (proveedor ocasional) → aprobación: queda esperando recepción
  async function procesoHastaRecepcion(items, precios) {
    await c.coord.get('/procesos/nuevo');
    const f = new FormData();
    Object.entries({ unidad_id: idRV, tipo_solicitud: 'COMPRA', area_id: areaId, prioridad: 'MEDIA', monto_estimado: '600' }).forEach(([k, v]) => f.append(k, v));
    items.forEach((it, i) => Object.entries(it).forEach(([k, v]) => f.append(`items[${i}][${k}]`, v)));
    const r = await c.coord.postMultipart('/procesos', f);
    const ruta = r.location;
    await c.gerente.get(ruta);
    await c.gerente.post(`${ruta}/aprobar-solicitud`, { decision: 'aprobar' });
    const d = await c.compras.get(ruta);
    const ids = idsItems(d.texto, /name="cot\[p1\]\[precio\]\[i(\d+)\]"/g);
    const cuadro = {
      fecha_evaluacion: '2026-12-01', moneda: 'BS', tipo_cambio: '6.96', justificacion: 'Único proveedor', paso: '2',
      'cot[p1][proveedor_id]': 'ocasional', 'cot[p1][ocasional_nombre]': `Ferretería Faltantes ${sufijo}`, 'cot[p1][ocasional_nit]': `NITF-${sufijo}-${ids[0]}`,
      seleccionada: 'p1', accion: 'enviar',
    };
    ids.forEach((id, i) => { cuadro[`cot[p1][precio][i${id}]`] = String(precios[i]); });
    await c.compras.post(`${ruta}/cuadro`, cuadro);
    await c.gerente.get(ruta);
    await c.gerente.post(`${ruta}/aprobar-cuadro`, { decision: 'aprobar' });
    return { ruta, ids, codigo: codigo((await c.compras.get(ruta)).texto) };
  }

  // =============== Caso 1: entrega parcial, saldo que llega después y un ítem que no se entregará ===============
  const p1 = await procesoHastaRecepcion(
    [{ descripcion: 'Guantes de nitrilo', cantidad: '10', unidad: 'par' }, { descripcion: 'Botas de goma', cantidad: '5', unidad: 'par' },
      { descripcion: 'Casco de seguridad', cantidad: '2', unidad: 'pza' }],
    [20, 50, 100],
  );
  const { ruta } = p1;
  const [A, B, Cc] = p1.ids;
  let d = await c.compras.get(`${ruta}?paso=4`);
  ok(estado(d.texto) === 'Esperando recepción', `Proceso ${p1.codigo} esperando recepción`, estado(d.texto));
  ok(d.texto.includes('¿Qué pasa con lo que falta?') && d.texto.includes('Llegará después') && d.texto.includes('No se entregará'),
    'El formulario de recepción ofrece decidir qué pasa con lo que falta');

  const base1 = { rec_fecha: '2026-12-02', rec_nro_factura: 'F-1', rec_tipo_bien: 'CONSUMO', paso: '4', accion: 'enviar' };
  const it = (id, cant, extra = {}) => Object.fromEntries(Object.entries({ cantidad: cant, estado: 'Aceptado', ...extra }).map(([k, v]) => [`it[i${id}][${k}]`, v]));
  await c.compras.post(`${ruta}/recepcion`, { ...base1, ...it(A, '10'), ...it(B, '3'), ...it(Cc, '0') });
  d = await c.compras.get(`${ruta}?paso=4`);
  ok(/Ítem 2: faltan 2 par\. Indique si llegará después/.test(flash(d.texto)) && estado(d.texto) === 'Esperando recepción',
    'Sin decidir qué pasa con lo que falta no se registra', flash(d.texto));

  await c.compras.post(`${ruta}/recepcion`, {
    ...base1, ...it(A, '10'), ...it(B, '3', { faltante: 'POSTERIOR' }), ...it(Cc, '0', { faltante: 'NO_ENTREGA' }),
  });
  d = await c.compras.get(`${ruta}?paso=4`);
  ok(/Ítem 3: justifique por qué no se entregará/.test(flash(d.texto)), '"No se entregará" exige justificación', flash(d.texto));

  await c.compras.post(`${ruta}/recepcion`, {
    ...base1, ...it(A, '10', { codigo_serie: 'LOTE-A' }), ...it(B, '3', { faltante: 'POSTERIOR', faltante_motivo: 'Llegan la próxima semana' }),
    ...it(Cc, '0', { faltante: 'NO_ENTREGA', faltante_motivo: 'Proveedor sin stock de cascos' }),
  });
  d = await c.compras.get(`${ruta}?paso=4`);
  ok(/Recepción parcial registrada/.test(flash(d.texto)) && estado(d.texto) === 'Esperando recepción' && d.texto.includes('Recepción parcial'),
    'Entrega parcial: la O.C. sigue abierta (sigue esperando recepción)', flash(d.texto));
  ok(d.texto.includes('Entrega N° 1') && d.texto.includes('Entrega N° 2 (saldo pendiente)'), 'Se ve la entrega N° 1 y el formulario de la N° 2');
  ok(!d.texto.includes(`it[i${A}][cantidad]`) && d.texto.includes(`it[i${B}][cantidad]`) && !d.texto.includes(`it[i${Cc}][cantidad]`),
    'La 2ª entrega solo pide el saldo que llegará después');
  ok(d.texto.includes('Ítems que no se entregarán') && d.texto.includes('Proveedor sin stock de cascos')
    && d.texto.includes('se podrá generar cuando termine la recepción'), 'El ítem que no se entregará queda listado con su justificación');
  ok(!d.texto.includes('Generar solicitud de faltantes'), 'Mientras hay saldo pendiente no se puede generar la solicitud de faltantes');
  let pr = await c.compras.get(`${ruta}/imprimir/recepcion?n=1`);
  ok(pr.status === 200 && pr.texto.includes('ÍTEMS INCOMPLETOS') && pr.texto.includes('Llegará después') && pr.texto.includes('(parcial)'),
    'El registro N° 1 impreso muestra los ítems incompletos');

  await c.compras.post(`${ruta}/recepcion`, { ...base1, rec_fecha: '2026-12-03', rec_nro_factura: 'F-2', ...it(B, '3') });
  d = await c.compras.get(`${ruta}?paso=4`);
  ok(/supera lo pendiente/.test(flash(d.texto)), 'No se puede recibir más que el saldo pendiente', flash(d.texto));
  await c.compras.post(`${ruta}/recepcion`, { ...base1, rec_fecha: '2026-12-03', rec_nro_factura: 'F-2', ...it(B, '2') });
  d = await c.compras.get(`${ruta}?paso=4`);
  ok(estado(d.texto) === 'Por entregar' && /genere la solicitud de faltantes/.test(flash(d.texto)),
    'Entrega N° 2 completa el saldo → pasa a la nota de entrega', flash(d.texto));
  ok(d.texto.includes('Entrega N° 2') && d.texto.includes('Generar solicitud de faltantes'), 'Recepción terminada: aparece el botón de faltantes');
  pr = await c.compras.get(`${ruta}/imprimir/recepcion?n=2`);
  ok(pr.status === 200 && pr.texto.includes('F-2') && !pr.texto.includes('ÍTEMS INCOMPLETOS'), 'El registro N° 2 se imprime aparte');

  let ini = await c.compras.get('/');
  ok(ini.texto.includes('Generar la solicitud de compra de los ítems faltantes') && ini.texto.includes(p1.codigo), 'Compras lo ve en Mis tareas');
  await c.coord.get(ruta);
  await c.coord.post(`${ruta}/generar-faltantes`, { paso: '4' });
  ok(/no está disponible|no puede/i.test(flash((await c.coord.get(ruta)).texto)), 'El solicitante no puede generar la solicitud de faltantes');

  await c.compras.get(ruta);
  await c.compras.post(`${ruta}/generar-faltantes`, { paso: '4' });
  d = await c.compras.get(`${ruta}?paso=4`);
  const codFalt = (flash(d.texto).match(/Solicitud de faltantes (RV-REQ-\d+) generada/) || [])[1];
  ok(codFalt && d.texto.includes(`Faltantes: ${codFalt}`) && !d.texto.includes('Generar solicitud de faltantes'), `Solicitud de faltantes ${codFalt} generada`, flash(d.texto));
  ok(Number(codFalt.split('-').pop()) > Number(p1.codigo.split('-').pop()), 'La solicitud de faltantes tiene el siguiente correlativo');
  await c.compras.post(`${ruta}/generar-faltantes`, { paso: '4' });
  ok(/no está disponible|no puede/i.test(flash((await c.compras.get(ruta)).texto)), 'No se genera dos veces');
  const rutaF = (d.texto.match(new RegExp(`href="(/procesos/\\d+)">Faltantes: ${codFalt}`)) || [])[1];

  d = await c.coord.get(rutaF);
  ok(estado(d.texto) === 'Faltantes por confirmar' && d.texto.includes(`Complementa a ${p1.codigo}`), 'La nueva solicitud complementa a la original');
  ok(d.texto.includes('Casco de seguridad') && !d.texto.includes('Guantes de nitrilo') && d.texto.includes('Confirmar y enviar a cotización'),
    'Solo trae el ítem faltante y el solicitante la puede confirmar');
  const idFalt = idsItems(d.texto, /name="it\[i(\d+)\]\[cantidad\]"/g)[0];
  ok((d.texto.match(new RegExp(`name="it\\[i${idFalt}\\]\\[cantidad\\]" value="(\\d+)"`)) || [])[1] === '2', 'Con la cantidad que faltó (2)');
  ini = await c.coord.get('/');
  ok(ini.texto.includes('Confirmar o ajustar la solicitud de los ítems faltantes') && ini.texto.includes(codFalt), 'El solicitante lo ve en Mis tareas');
  ok(!(await c.gerente.get('/')).texto.includes(codFalt), 'Gerencia no tiene tarea de revisión presupuestaria para los faltantes');
  await c.compras.get(rutaF);
  await c.compras.post(`${rutaF}/confirmar-faltantes`, { [`it[i${idFalt}][cantidad]`]: '2' });
  ok(estado((await c.compras.get(rutaF)).texto) === 'Faltantes por confirmar', 'Compras no puede confirmar por el solicitante');

  await c.coord.get(rutaF);
  await c.coord.post(`${rutaF}/confirmar-faltantes`, { [`it[i${idFalt}][cantidad]`]: '3', comentarios: 'Ahora necesitamos 3' });
  d = await c.coord.get(rutaF);
  ok(estado(d.texto) === 'En cotización' && /directo a Compras/.test(flash(d.texto)), 'Confirmada → directo a cotización (sin revisión presupuestaria)', flash(d.texto));
  d = await c.coord.get(`${rutaF}?paso=1`);
  ok(/<td class="right">3<\/td>/.test(d.texto) && d.texto.includes('Ahora necesitamos 3'), 'Se guardó la cantidad ajustada');
  pr = await c.coord.get(`${rutaF}/imprimir/solicitud`);
  ok(pr.texto.includes('SOLICITUD DE FALTANTES') && pr.texto.includes(p1.codigo), 'La solicitud impresa indica a qué requerimiento complementa');

  // La original sigue normal hasta la nota de entrega, solo con lo recibido
  d = await c.adm.get(`${ruta}?paso=5`);
  ok(new RegExp(`name="it\\[i${A}\\]\\[cantidad\\]"[^>]*value="10"`).test(d.texto) && new RegExp(`name="it\\[i${Cc}\\]\\[cantidad\\]"[^>]*value="0"`).test(d.texto),
    'La nota de entrega propone lo recibido (10, 5 y 0)');
  const ne = { ne_fecha: '2026-12-04', ne_entregado_a: 'coord faltantes', accion: 'entregar', paso: '5' };
  await c.adm.post(`${ruta}/entrega`, { ...ne, [`it[i${A}][cantidad]`]: '10', [`it[i${B}][cantidad]`]: '6', [`it[i${Cc}][cantidad]`]: '0' });
  ok(/más de lo recibido/.test(flash((await c.adm.get(`${ruta}?paso=5`)).texto)), 'No se entrega más de lo recibido');
  await c.adm.post(`${ruta}/entrega`, { ...ne, [`it[i${A}][cantidad]`]: '10', [`it[i${B}][cantidad]`]: '5', [`it[i${Cc}][cantidad]`]: '0' });
  d = await c.adm.get(ruta);
  ok(estado(d.texto) === 'Cerrado', 'Nota de entrega emitida: proceso original cerrado');
  pr = await c.adm.get(`${ruta}/imprimir/nota-entrega`);
  ok(pr.texto.includes('ÍTEMS NO ENTREGADOS POR EL PROVEEDOR') && pr.texto.includes(codFalt) && pr.texto.includes('LOTE-A'),
    'La nota de entrega impresa menciona los faltantes y la nueva solicitud');

  const idProv = (await c.compras.get('/proveedores')).texto.match(new RegExp(`href="/proveedores/(\\d+)"><strong>Ferretería Faltantes ${sufijo}`));
  if (idProv) {
    const ficha = await c.compras.get(`/proveedores/${idProv[1]}`);
    ok(ficha.texto.includes('No entregó lo pedido') && ficha.texto.includes('Proveedor sin stock de cascos'), 'El incumplimiento queda como incidencia del proveedor');
  } else ok(false, 'Proveedor ocasional encontrado en el registro');

  // =============== Caso 2: no llega nada; anular la solicitud de faltantes permite generarla de nuevo ===============
  const p2 = await procesoHastaRecepcion([{ descripcion: 'Filtro de aceite', cantidad: '4', unidad: 'pza' }], [80]);
  await c.compras.get(`${p2.ruta}?paso=4`);
  await c.compras.post(`${p2.ruta}/recepcion`, { paso: '4', accion: 'enviar', ...it(p2.ids[0], '0') });
  ok(/Indique si llegará después/.test(flash((await c.compras.get(`${p2.ruta}?paso=4`)).texto)), 'Sin nada recibido ni decisión no se registra');
  await c.compras.post(`${p2.ruta}/recepcion`, {
    paso: '4', accion: 'enviar', ...it(p2.ids[0], '0', { faltante: 'NO_ENTREGA', faltante_motivo: 'Proveedor canceló el pedido' }),
  });
  d = await c.compras.get(`${p2.ruta}?paso=4`);
  ok(estado(d.texto) === 'Cerrado' && /cerró sin nota de entrega/.test(flash(d.texto)), 'Nada recibido → cerrado sin nota de entrega', flash(d.texto));
  ok(!d.texto.includes('Entregas registradas') && d.texto.includes('Generar solicitud de faltantes'), 'Sin entregas registradas y con botón de faltantes');
  ok((await c.compras.get(`${p2.ruta}?paso=5`)).texto.includes('no hay nota de entrega'), 'Paso 5 "No aplica" sin material');
  await c.compras.post(`${p2.ruta}/generar-faltantes`, { paso: '4' });
  d = await c.compras.get(`${p2.ruta}?paso=4`);
  const rutaF2 = (d.texto.match(/href="(\/procesos\/\d+)">Faltantes: RV-REQ-\d+/) || [])[1];
  await c.coord.get(rutaF2);
  await c.coord.post(`${rutaF2}/anular`, { comentario: 'Ya no se necesita' });
  ok(estado((await c.coord.get(rutaF2)).texto) === 'Anulado', 'El solicitante puede anular la solicitud de faltantes');
  d = await c.compras.get(`${p2.ruta}?paso=4`);
  ok(d.texto.includes('Generar solicitud de faltantes'), 'Anulada la solicitud de faltantes, se puede volver a generar');

  console.log(fallos ? `\n${fallos} FALLO(S)` : '\nTODO OK');
  process.exit(fallos ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
