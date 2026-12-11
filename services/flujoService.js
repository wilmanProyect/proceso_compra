// Acciones del flujo de compras, independientes de HTTP: las usan la web (formularios) y la API (app móvil).
// Cada acción recibe (usuario, proceso, datos, ctx) con datos ya normalizados y valida todo de nuevo.
const db = require('../config/db');
const procesoModel = require('../models/procesoModel');
const formularioModel = require('../models/formularioModel');
const unidadModel = require('../models/unidadModel');
const correlativo = require('../utils/correlativo');
const C = require('../utils/constantes');
const fmt = require('../utils/formato');
const { texto, numero, fecha, bool, opcion } = require('../utils/entrada');
const {
  ErrorValidacion, ErrorFlujo, ErrorNoEncontrado, ErrorSinAcceso, ErrorNoDisponible,
} = require('../utils/errores');
const { calcularAcciones } = require('./acciones');
const proveedorService = require('./proveedorService');

function exigir(valor, mensaje, max = 4000) {
  const v = texto(valor, max);
  if (!v) throw new ErrorValidacion([mensaje]);
  return v;
}

function comentario(d) { return texto(d.comentario, 4000); }
function decision(d) { return texto(d.decision, 20); }
function documentoSolicitud(p) { return p.tipo_solicitud === 'EQUIPO_TECNOLOGICO' ? 'ACTA_TECNOLOGICO' : 'SOLICITUD'; }
function montoBs(p, total) { return p.moneda === 'USD' ? total * Number(p.tipo_cambio) : total; }

// ===================== Fase 1 =====================
async function anular(u, p, d, ctx) {
  await db.transaccion((c) => procesoModel.transicion(c, p.id, ['PENDIENTE_APROBACION', 'FALTANTES_POR_CONFIRMAR'], 'ANULADO', u.id, 'Solicitud anulada', texto(d.comentario, 2000), ctx));
  return 'Solicitud anulada.';
}

async function aprobarSolicitud(u, p, d, ctx) {
  if (decision(d) === 'rechazar') {
    const motivo = exigir(d.comentario, 'Indique el motivo del rechazo para comunicarlo al Coordinador de Área.');
    await db.transaccion(async (c) => {
      await procesoModel.actualizar(c, p.id, { motivo_rechazo: motivo });
      await procesoModel.transicion(c, p.id, 'PENDIENTE_APROBACION', 'RECHAZADO', u.id, 'Solicitud rechazada en revisión presupuestaria', motivo, ctx);
    });
    return 'Solicitud rechazada. El solicitante verá el motivo en el proceso.';
  }
  await db.transaccion(async (c) => {
    await procesoModel.firmar(c, p.id, documentoSolicitud(p), 'AUTORIZADO', u, ctx);
    await procesoModel.transicion(c, p.id, 'PENDIENTE_APROBACION', 'EN_COTIZACION', u.id, 'Revisión presupuestaria aprobada', comentario(d), ctx);
  });
  return 'Solicitud aprobada. Pasa a gestión de cotizaciones.';
}

// datos.cotizaciones = [{ orden (1-3), proveedor, contacto, telefono, criterios: {1: 8, ...}, precios: {itemId: precio}, seleccionada }]
// Calificación de cada criterio del cuadro: de 1 a 10, en medios puntos
const NOTA_MIN = 1;
const NOTA_MAX = 10;

function normalizarCuadro(p, d) {
  const usadas = new Set();
  const erroresCalificacion = [];
  let haySeleccionada = false;
  const cotizaciones = [];
  [].concat(d.cotizaciones || []).forEach((cot) => {
    const orden = Number(cot && cot.orden);
    const proveedor = texto(cot && cot.proveedor, 200);
    if (!Number.isInteger(orden) || orden < 1 || orden > 3 || usadas.has(orden) || !proveedor) return;
    usadas.add(orden);
    const criterios = {};
    const crit = cot.criterios || {};
    C.CRITERIOS.forEach((nombreCrit, n) => {
      const v = numero(crit[n + 1]);
      if (v === null) return;
      if (v < NOTA_MIN || v > NOTA_MAX || !Number.isInteger(v * 2)) {
        erroresCalificacion.push(`Proveedor ${orden} · ${nombreCrit}: la calificación debe ser de ${NOTA_MIN} a ${NOTA_MAX} (se permiten medios puntos, ej. 8,5). Se ingresó ${v}.`);
        return;
      }
      criterios[n + 1] = v;
    });
    const precios = {};
    const pr = cot.precios || {};
    p.items.forEach((it) => {
      const v = numero(pr[it.id]);
      if (v !== null && v >= 0) precios[it.id] = v;
    });
    const total = p.items.reduce((s, it) => s + (precios[it.id] || 0) * Number(it.cantidad), 0);
    // Solo un proveedor adjudicado
    const seleccionada = bool(cot.seleccionada) && !haySeleccionada;
    if (seleccionada) haySeleccionada = true;
    const reg = cot.registro || {};
    cotizaciones.push({
      orden,
      proveedor,
      proveedor_id: cot.proveedor_id || null,
      registro: reg,
      contacto: texto(cot.contacto, 150) || reg.contacto || '',
      telefono: texto(cot.telefono, 60) || reg.telefono || '',
      criterios,
      precios,
      total,
      seleccionada,
    });
  });
  cotizaciones.sort((a, b) => a.orden - b.orden);
  return {
    moneda: opcion(d.moneda, C.MONEDAS, 'BS'),
    tipo_cambio: numero(d.tipo_cambio) > 0 ? numero(d.tipo_cambio) : 6.96,
    fecha_evaluacion: fecha(d.fecha_evaluacion) || fmt.hoy(),
    justificacion: texto(d.justificacion, 4000),
    cotizaciones,
    erroresCalificacion,
  };
}

async function persistirCuadro(u, p, datos, enviar, ctx) {
  await db.transaccion(async (c) => {
    await procesoModel.actualizar(c, p.id, {
      moneda: datos.moneda, tipo_cambio: datos.tipo_cambio, fecha_evaluacion: datos.fecha_evaluacion, justificacion: datos.justificacion,
    });
    // Se actualiza cada cotización en su lugar (por orden) para conservar su id y uuid (la app móvil los usa).
    // Los datos bancarios se conservan solo si el proveedor de esa posición no cambió.
    const previas = Object.fromEntries(p.cotizaciones.map((x) => [x.orden, x]));
    await c.query(
      'DELETE FROM cotizaciones WHERE proceso_id=$1 AND NOT (orden = ANY($2::int[]))',
      [p.id, datos.cotizaciones.map((cot) => cot.orden)],
    );
    for (const cot of datos.cotizaciones) {
      const mismo = previas[cot.orden] && String(previas[cot.orden].proveedor_id || '') === String(cot.proveedor_id || '')
        && previas[cot.orden].proveedor === cot.proveedor;
      const prev = mismo ? previas[cot.orden] : (cot.registro || {});
      const { rows } = await c.query(
        `INSERT INTO cotizaciones (proceso_id, orden, proveedor, contacto, telefono, nit, email, cuenta_bancaria, banco, seleccionada, criterios, proveedor_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (proceso_id, orden) DO UPDATE SET
           proveedor=EXCLUDED.proveedor, contacto=EXCLUDED.contacto, telefono=EXCLUDED.telefono, nit=EXCLUDED.nit,
           email=EXCLUDED.email, cuenta_bancaria=EXCLUDED.cuenta_bancaria, banco=EXCLUDED.banco,
           seleccionada=EXCLUDED.seleccionada, criterios=EXCLUDED.criterios, proveedor_id=EXCLUDED.proveedor_id
         RETURNING id`,
        [p.id, cot.orden, cot.proveedor, cot.contacto, cot.telefono, prev.nit || '', prev.email || '',
          prev.cuenta_bancaria || '', prev.banco || '', cot.seleccionada, JSON.stringify(cot.criterios), cot.proveedor_id || null],
      );
      await c.query('DELETE FROM cotizacion_precios WHERE cotizacion_id=$1', [rows[0].id]);
      for (const [itemId, precio] of Object.entries(cot.precios)) {
        await c.query('INSERT INTO cotizacion_precios (cotizacion_id, item_id, precio_unitario) VALUES ($1,$2,$3)', [rows[0].id, itemId, precio]);
      }
    }
    if (!p.firmas[`${documentoSolicitud(p)}.RECIBIDO`]) {
      await procesoModel.firmar(c, p.id, documentoSolicitud(p), 'RECIBIDO', u, ctx);
    }
    if (enviar) {
      await procesoModel.firmar(c, p.id, 'CUADRO', 'EVALUADOR', u, ctx);
      await procesoModel.transicion(c, p.id, 'EN_COTIZACION', 'COTIZACION_POR_APROBAR', u.id, 'Cuadro comparativo enviado a aprobación', '', ctx);
    }
  });
}

// datos.enviar = true envía a aprobación; si no, guarda borrador. Si el envío no es válido, guarda el borrador igual.
// Cada cotización se vincula a un proveedor del registro (o a uno ocasional de emergencia, 4.2.6)
async function resolverProveedores(u, p, d) {
  const cotizaciones = [];
  const vistos = new Set();
  for (const cot of [].concat(d.cotizaciones || [])) {
    if (!cot) continue;
    const prov = await proveedorService.resolverParaCuadro(u, cot, p.id);
    if (!prov) continue;
    if (vistos.has(String(prov.id))) throw new ErrorValidacion([`${prov.razon_social} está repetido en el cuadro: cada cotización debe ser de un proveedor distinto.`]);
    vistos.add(String(prov.id));
    cotizaciones.push({ ...cot, proveedor: prov.razon_social, proveedor_id: prov.id, registro: prov });
  }
  return { ...d, cotizaciones };
}

async function guardarCuadro(u, p, d, ctx) {
  const datos = normalizarCuadro(p, await resolverProveedores(u, p, d));
  const enviar = bool(d.enviar);
  // Calificación fuera de 1-10: se guarda el resto y se avisa (no se envía)
  if (datos.erroresCalificacion.length) {
    await persistirCuadro(u, p, datos, false, ctx);
    throw new ErrorValidacion(datos.erroresCalificacion);
  }
  if (enviar) {
    const errores = [];
    const sel = datos.cotizaciones.find((c) => c.seleccionada);
    if (!datos.cotizaciones.length) errores.push('Registre al menos un proveedor.');
    if (!sel) errores.push('Seleccione el proveedor adjudicado.');
    if (sel && p.items.some((it) => sel.precios[it.id] === undefined)) errores.push('El proveedor adjudicado debe tener precio en todos los ítems.');
    if (!datos.justificacion) errores.push('Escriba la justificación de la adjudicación.');
    if (sel) {
      const monto = montoBs({ ...p, ...datos }, sel.total);
      const requeridas = C.cotizacionesRequeridas(monto);
      const necesarias = Math.max(1, requeridas);
      if (datos.cotizaciones.length < necesarias && !p.excepcion_cotizaciones) {
        errores.push(`Para un monto de Bs ${fmt.dinero(monto)} se requieren ${requeridas} cotización(es) formal(es) y hay ${datos.cotizaciones.length}. `
          + 'El proceso está bloqueado: complete las cotizaciones o solicite a Gerencia una excepción.');
      }
    }
    if (errores.length) {
      await persistirCuadro(u, p, datos, false, ctx);
      throw new ErrorValidacion(errores);
    }
  }
  await persistirCuadro(u, p, datos, enviar, ctx);
  return enviar ? 'Cuadro comparativo enviado a aprobación de Gerencia.' : 'Cuadro comparativo guardado.';
}

async function desbloquear(u, p, d, ctx) {
  const motivo = exigir(d.motivo, 'Indique el motivo de la excepción.');
  await db.transaccion(async (c) => {
    await procesoModel.actualizar(c, p.id, {
      excepcion_cotizaciones: true, excepcion_motivo: motivo, excepcion_usuario_id: u.id, excepcion_fecha: new Date(),
    });
    await procesoModel.evento(c, p.id, u.id, 'Excepción autorizada: se permite continuar sin el número mínimo de cotizaciones', motivo, null, ctx);
  });
  return 'Excepción registrada. El proceso puede continuar sin el número mínimo de cotizaciones.';
}

async function aprobarCuadro(u, p, d, ctx) {
  if (decision(d) === 'observar') {
    const obs = exigir(d.comentario, 'Indique las observaciones para el Responsable de Compras.');
    await db.transaccion(async (c) => {
      await procesoModel.quitarFirma(c, p.id, 'CUADRO', 'EVALUADOR');
      await procesoModel.transicion(c, p.id, 'COTIZACION_POR_APROBAR', 'EN_COTIZACION', u.id, 'Cuadro comparativo observado', obs, ctx);
    });
    return 'Cuadro devuelto con observaciones.';
  }
  const unidad = await unidadModel.obtener(p.unidad_id);
  await db.transaccion(async (c) => {
    await procesoModel.firmar(c, p.id, 'CUADRO', 'APROBADO', u, ctx);
    await formularioModel.congelarDocumento(c, p.id, 'CUADRO');
    if (p.requiere_oc) {
      await procesoModel.actualizar(c, p.id, {
        oc_lugar_entrega: p.oc_lugar_entrega || unidad.lugar_entrega,
        oc_lugar_cobranza: p.oc_lugar_cobranza || unidad.lugar_cobranza,
        oc_datos_factura: p.oc_datos_factura || [unidad.razon_social, unidad.nit && `NIT: ${unidad.nit}`].filter(Boolean).join(' - '),
      });
      await procesoModel.transicion(c, p.id, 'COTIZACION_POR_APROBAR', 'OC_EN_PREPARACION', u.id, 'Cuadro comparativo aprobado', comentario(d), ctx);
    } else {
      await procesoModel.transicion(c, p.id, 'COTIZACION_POR_APROBAR', 'EN_SEGUIMIENTO', u.id,
        'Cuadro comparativo aprobado (no requiere orden de compra)', comentario(d), ctx);
    }
  });
  return p.requiere_oc ? 'Cuadro aprobado. Pasa a emisión de la orden de compra.' : 'Cuadro aprobado. Pasa a seguimiento de la compra.';
}

// Completa los datos vacíos del proveedor en el registro con los que se cargaron en la OC (nunca sobrescribe)
async function completarRegistro(c, proveedorId, prov) {
  const { rows: [reg] } = await c.query('SELECT * FROM proveedores WHERE id=$1', [proveedorId]);
  if (!reg) return;
  const cambios = {};
  ['telefono', 'contacto', 'email', 'cuenta_bancaria', 'banco'].forEach((k) => {
    const v = texto(prov[k], 150);
    if (!reg[k] && v) cambios[k] = v;
  });
  const nit = texto(prov.nit, 40);
  if (!reg.nit && nit) {
    const { rows } = await c.query("SELECT 1 FROM proveedores WHERE lower(nit)=lower($1) AND nit <> '' AND id <> $2", [nit, proveedorId]);
    if (!rows.length) cambios.nit = nit;
  }
  const claves = Object.keys(cambios);
  if (!claves.length) return;
  await c.query(
    `UPDATE proveedores SET ${claves.map((k, i) => `${k}=$${i + 1}`).join(', ')}, actualizado_en=NOW() WHERE id=$${claves.length + 1}`,
    [...claves.map((k) => cambios[k]), proveedorId],
  );
}

// datos.emitir = true emite la OC (asigna número); datos.proveedor = { nit, telefono, contacto, email, cuenta_bancaria, banco }
async function guardarOc(u, p, d, ctx) {
  const sel = p.seleccionada;
  const prov = d.proveedor || {};
  const descuento = Math.max(0, numero(d.oc_descuento) || 0);
  const campos = {
    prioridad: opcion(d.prioridad, C.PRIORIDADES, p.prioridad),
    oc_plazo_entrega: texto(d.oc_plazo_entrega, 200),
    oc_condicion_pago: texto(d.oc_condicion_pago, 200),
    oc_lugar_entrega: texto(d.oc_lugar_entrega, 250),
    oc_lugar_cobranza: texto(d.oc_lugar_cobranza, 250),
    oc_certificado: texto(d.oc_certificado, 250),
    oc_datos_factura: texto(d.oc_datos_factura, 2000),
    oc_descuento: descuento,
    oc_comentarios: texto(d.oc_comentarios, 4000),
  };
  const emitir = bool(d.emitir);
  const errores = [];
  if (emitir) {
    if (!sel) errores.push('No hay proveedor adjudicado en el cuadro comparativo.');
    if (!campos.oc_plazo_entrega) errores.push('Indique el plazo o fecha de entrega.');
    if (!campos.oc_condicion_pago) errores.push('Indique la condición de pago.');
    if (!campos.oc_lugar_entrega) errores.push('Indique el lugar de entrega.');
    if (sel && descuento > sel.total) errores.push('El descuento no puede ser mayor al monto total.');
  }

  await db.transaccion(async (c) => {
    await procesoModel.actualizar(c, p.id, campos);
    if (sel) {
      await c.query(
        'UPDATE cotizaciones SET nit=$1, telefono=$2, contacto=$3, email=$4, cuenta_bancaria=$5, banco=$6 WHERE id=$7',
        [texto(prov.nit, 40), texto(prov.telefono, 60), texto(prov.contacto, 150), texto(prov.email, 150),
          texto(prov.cuenta_bancaria, 60), texto(prov.banco, 100), sel.id],
      );
      if (sel.proveedor_id) await completarRegistro(c, sel.proveedor_id, prov);
    }
    if (emitir && !errores.length) {
      if (!p.oc_numero) {
        const gestion = fmt.gestionActual();
        const numeroOc = await correlativo.siguiente(c, p.unidad_id, 'ORDEN_COMPRA', gestion);
        await procesoModel.actualizar(c, p.id, { oc_numero: numeroOc, oc_gestion: gestion, oc_fecha_emision: fmt.hoy() });
      }
      await procesoModel.firmar(c, p.id, 'ORDEN_COMPRA', 'SOLICITADO', u, ctx);
      await procesoModel.transicion(c, p.id, 'OC_EN_PREPARACION', 'OC_POR_AUTORIZAR', u.id, 'Orden de compra emitida, pendiente de autorización', '', ctx);
    }
  });
  if (errores.length) throw new ErrorValidacion(errores);
  return emitir ? 'Orden de compra emitida y enviada a autorización de Gerencia.' : 'Orden de compra guardada.';
}

async function autorizarOc(u, p, d, ctx) {
  if (decision(d) === 'observar') {
    const obs = exigir(d.comentario, 'Indique las observaciones de la orden de compra.');
    await db.transaccion(async (c) => {
      await procesoModel.quitarFirma(c, p.id, 'ORDEN_COMPRA', 'SOLICITADO');
      await procesoModel.transicion(c, p.id, 'OC_POR_AUTORIZAR', 'OC_EN_PREPARACION', u.id, 'Orden de compra observada', obs, ctx);
    });
    return 'Orden de compra devuelta con observaciones.';
  }
  await db.transaccion(async (c) => {
    await procesoModel.firmar(c, p.id, 'ORDEN_COMPRA', 'AUTORIZADO', u, ctx);
    await formularioModel.congelarDocumento(c, p.id, 'ORDEN_COMPRA');
    await procesoModel.transicion(c, p.id, 'OC_POR_AUTORIZAR', 'EN_SEGUIMIENTO', u.id, 'Orden de compra autorizada', comentario(d), ctx);
  });
  return `Orden de compra ${fmt.codigoOc(p)} autorizada.`;
}

async function seguimiento(u, p, d, ctx) {
  const nota = exigir(d.comentario, 'Escriba la nota de seguimiento.');
  await procesoModel.evento(db, p.id, u.id, 'Seguimiento', nota, null, ctx);
  return 'Seguimiento registrado.';
}

async function cerrarServicio(u, p, d, ctx) {
  const conclusion = exigir(d.comentario, 'Describa la conclusión del servicio.');
  await db.transaccion(async (c) => {
    await procesoModel.actualizar(c, p.id, { cierre_comentario: conclusion });
    await procesoModel.transicion(c, p.id, 'EN_SEGUIMIENTO', 'CERRADO', u.id, 'Servicio concluido y proceso cerrado', conclusion, ctx);
  });
  return 'Proceso de servicio cerrado.';
}

// ===================== Fase 2 =====================
// Ítems que esperan entrega: con saldo y sin decisión de "no se entregará"
function itemsPorRecibir(p) { return p.items.filter((it) => it.saldo > 0 && it.faltante !== 'NO_ENTREGA'); }

function listaFaltantes(lista) {
  return lista.map((it) => `• Ítem ${it.nro} ${it.descripcion}: ${fmt.cantidad(it.cant)} ${it.unidad}${it.motivo ? ` — ${it.motivo}` : ''}`).join('\n');
}

// Registro de inspección y recepción de UNA entrega del proveedor (puede haber varias por proceso).
// datos.items = { itemId: { cantidad, estado, codigo_serie, modelo, observaciones, faltante, faltante_motivo } }
// datos.enviar = true registra la entrega. Lo que no llegó (o llegó rechazado) se decide por ítem:
//   POSTERIOR  → llegará después: la O.C. sigue abierta y se registra otra entrega
//   NO_ENTREGA → no se entregará (justificación obligatoria): luego Compras genera la solicitud de faltantes
async function guardarRecepcion(u, p, d, ctx) {
  const enviar = bool(d.enviar);
  const campos = {
    rec_fecha: fecha(d.rec_fecha),
    rec_nro_factura: texto(d.rec_nro_factura, 80),
    rec_tipo_bien: opcion(d.rec_tipo_bien, C.TIPOS_BIEN, ''),
    rec_cantidad_ok: bool(d.rec_cantidad_ok),
    rec_estado_ok: bool(d.rec_estado_ok),
    rec_documentacion_ok: bool(d.rec_documentacion_ok),
    rec_accesorios_ok: bool(d.rec_accesorios_ok),
    rec_especificaciones_ok: bool(d.rec_especificaciones_ok),
    rec_comentarios: texto(d.rec_comentarios, 4000),
  };
  const enviados = d.items || {};
  const items = itemsPorRecibir(p).map((it) => {
    const x = enviados[it.id] || {};
    const est = texto(x.estado, 40);
    return {
      id: it.id,
      original: it,
      rec_codigo_serie: texto(x.codigo_serie, 120),
      rec_modelo: texto(x.modelo, 120),
      rec_cantidad: numero(x.cantidad),
      rec_estado: C.ESTADOS_INSPECCION.includes(est) ? est : '',
      rec_observaciones: texto(x.observaciones, 1000),
      rec_faltante: opcion(x.faltante, C.FALTANTES, ''),
      rec_faltante_motivo: texto(x.faltante_motivo, 1000),
    };
  });

  const errores = [];
  let recibeAlgo = false;
  if (enviar) {
    if (!items.length) errores.push('No hay ítems pendientes de recepción.');
    items.forEach((it) => {
      const { nro, saldo, unidad } = it.original;
      const cant = it.rec_cantidad;
      if (cant === null || cant < 0) { errores.push(`Ítem ${nro}: indique la cantidad recibida (0 si no llegó).`); return; }
      if (cant > saldo) errores.push(`Ítem ${nro}: lo recibido (${fmt.cantidad(cant)}) supera lo pendiente (${fmt.cantidad(saldo)} ${unidad}).`);
      if (cant > 0) {
        recibeAlgo = true;
        if (!it.rec_estado) errores.push(`Ítem ${nro}: indique el estado de inspección.`);
      }
      it.aceptado = cant > 0 && it.rec_estado !== 'Rechazado' ? Math.min(cant, saldo) : 0;
      it.queda = Math.max(0, saldo - it.aceptado);
      if (it.queda > 0) {
        if (!it.rec_faltante) errores.push(`Ítem ${nro}: faltan ${fmt.cantidad(it.queda)} ${unidad}. Indique si llegará después o si no se entregará.`);
        else if (it.rec_faltante === 'NO_ENTREGA' && !it.rec_faltante_motivo) errores.push(`Ítem ${nro}: justifique por qué no se entregará.`);
      }
    });
    if (recibeAlgo) {
      if (!campos.rec_fecha) errores.push('Indique la fecha de recepción.');
      if (!campos.rec_tipo_bien) errores.push('Seleccione el tipo de bien.');
    } else if (items.length && !errores.length && !items.some((it) => it.queda > 0 && it.rec_faltante === 'NO_ENTREGA')) {
      errores.push('No registró ninguna cantidad recibida. Si el proveedor ya no entregará lo pendiente, márquelo como "No se entregará" y justifíquelo.');
    }
  }

  let resultado = null;
  await db.transaccion(async (c) => {
    await procesoModel.actualizar(c, p.id, campos);
    for (const it of items) {
      await c.query(
        `UPDATE proceso_items SET rec_codigo_serie=$1, rec_modelo=$2, rec_cantidad=$3, rec_estado=$4, rec_observaciones=$5,
           rec_faltante=$6, rec_faltante_motivo=$7
         WHERE id=$8 AND proceso_id=$9`,
        [it.rec_codigo_serie, it.rec_modelo, it.rec_cantidad, it.rec_estado, it.rec_observaciones,
          it.rec_faltante, it.rec_faltante_motivo, it.id, p.id],
      );
    }
    if (!enviar || errores.length) return;

    const nroEntrega = p.recepciones.length + 1;
    if (recibeAlgo) {
      const copia = items.map((it) => {
        const recibio = it.rec_cantidad > 0;
        return {
          item_id: Number(it.id),
          nro: it.original.nro,
          descripcion: it.original.descripcion,
          unidad: it.original.unidad,
          pedido: Number(it.original.cantidad),
          cantidad: it.rec_cantidad,
          estado: recibio ? it.rec_estado : '',
          codigo_serie: recibio ? it.rec_codigo_serie : '',
          modelo: recibio ? it.rec_modelo : '',
          observaciones: it.rec_observaciones,
          pendiente: it.queda,
          faltante: it.queda > 0 ? it.rec_faltante : '',
          faltante_motivo: it.queda > 0 ? it.rec_faltante_motivo : '',
        };
      });
      await c.query(
        `INSERT INTO recepciones (proceso_id, nro, fecha, nro_factura, tipo_bien, cantidad_ok, estado_ok, documentacion_ok,
           accesorios_ok, especificaciones_ok, comentarios, items, usuario_id, firma_nombre, firma_cargo, origen, encabezado)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [p.id, nroEntrega, campos.rec_fecha, campos.rec_nro_factura, campos.rec_tipo_bien, campos.rec_cantidad_ok,
          campos.rec_estado_ok, campos.rec_documentacion_ok, campos.rec_accesorios_ok, campos.rec_especificaciones_ok,
          campos.rec_comentarios, JSON.stringify(copia), u.id, u.nombre, u.cargo || u.rol_nombre || '',
          ctx.origen === 'MOVIL' ? 'MOVIL' : 'WEB', await formularioModel.encabezadoVigente(c, p.id, 'RECEPCION')],
      );
      await proveedorService.registrarIncidenciasRecepcion(c, p, items.filter((it) => it.rec_cantidad > 0), u);
    }

    // Acumula lo aceptado, guarda la decisión sobre lo que falta y limpia el borrador para la próxima entrega
    for (const it of items) {
      await c.query(
        `UPDATE proceso_items SET recibido = recibido + $1, faltante=$2, faltante_motivo=$3,
           rec_cantidad=NULL, rec_estado='', rec_codigo_serie='', rec_modelo='', rec_observaciones='',
           rec_faltante='', rec_faltante_motivo=''
         WHERE id=$4 AND proceso_id=$5`,
        [it.aceptado, it.queda > 0 ? it.rec_faltante : '', it.queda > 0 ? it.rec_faltante_motivo : '', it.id, p.id],
      );
    }
    const noEntrega = items.filter((it) => it.queda > 0 && it.rec_faltante === 'NO_ENTREGA');
    await proveedorService.registrarIncidenciasFaltantes(c, p, noEntrega.map((it) => ({
      descripcion: it.original.descripcion, cantidad: it.queda, unidad: it.original.unidad, motivo: it.rec_faltante_motivo,
    })), u);
    await procesoModel.actualizar(c, p.id, {
      rec_fecha: null, rec_nro_factura: '', rec_tipo_bien: '', rec_cantidad_ok: false, rec_estado_ok: false,
      rec_documentacion_ok: false, rec_accesorios_ok: false, rec_especificaciones_ok: false, rec_comentarios: '',
    });

    const resumen = (lista) => listaFaltantes(lista.map((it) => ({
      nro: it.original.nro, descripcion: it.original.descripcion, cant: it.queda, unidad: it.original.unidad, motivo: it.rec_faltante_motivo,
    })));
    const posteriores = items.filter((it) => it.queda > 0 && it.rec_faltante === 'POSTERIOR');
    const totalRecibido = p.items.reduce((acc, it) => acc + Number(it.recibido), 0) + items.reduce((acc, it) => acc + it.aceptado, 0);
    const titulo = recibeAlgo ? `Recepción N° ${nroEntrega} registrada` : 'Saldo pendiente marcado como no entregado';
    // También cuentan los "no se entregará" decididos en entregas anteriores
    const hayFaltantes = noEntrega.length > 0 || p.items.some((x) => x.faltante === 'NO_ENTREGA' && x.saldo > 0);
    const notaNoEntrega = noEntrega.length ? `\nNo se entregará:\n${resumen(noEntrega)}` : '';
    if (posteriores.length) {
      await procesoModel.evento(c, p.id, u.id, `${titulo} (parcial): la orden de compra sigue abierta`,
        `Llegará después:\n${resumen(posteriores)}${notaNoEntrega}`, null, ctx);
      resultado = 'PARCIAL';
    } else if (totalRecibido <= 0) {
      await procesoModel.transicion(c, p.id, 'EN_SEGUIMIENTO', 'CERRADO', u.id,
        `${titulo}: no se recibió ningún ítem. Proceso cerrado sin nota de entrega`, notaNoEntrega.trim(), ctx);
      resultado = 'SIN_MATERIAL';
    } else {
      await procesoModel.transicion(c, p.id, 'EN_SEGUIMIENTO', 'EN_ALMACEN', u.id,
        `${titulo}: recepción completada${hayFaltantes ? ' con faltantes' : ''}`, notaNoEntrega.trim(), ctx);
      resultado = 'COMPLETA';
    }
    if (hayFaltantes) resultado += '+FALTANTES';
  });
  if (errores.length) throw new ErrorValidacion(errores);
  if (!resultado) return 'Recepción guardada.';
  const conFaltantes = resultado.endsWith('+FALTANTES')
    ? ' Hay ítems que no se entregarán: genere la solicitud de faltantes desde el paso 4.' : '';
  if (resultado.startsWith('PARCIAL')) {
    return 'Recepción parcial registrada. La orden de compra sigue abierta hasta que llegue el saldo.'
      + `${conFaltantes ? ' La solicitud de faltantes se podrá generar cuando termine la recepción.' : ''}`;
  }
  if (resultado.startsWith('SIN_MATERIAL')) return `No se recibió ningún ítem: el proceso se cerró sin nota de entrega.${conFaltantes}`;
  return `Recepción registrada. Pasa al Coord. Adm. y RRHH para emitir la nota de entrega.${conFaltantes}`;
}

// datos.items = { itemId: { cantidad } }; datos.entregar = true emite la nota de entrega (asigna número) y cierra el proceso
async function entrega(u, p, d, ctx) {
  const entregar = bool(d.entregar);
  const campos = {
    ne_fecha: fecha(d.ne_fecha),
    ne_entregado_a: texto(d.ne_entregado_a, 150),
  };
  const enviados = d.items || {};
  const items = p.items.map((it) => ({ id: it.id, original: it, cantidad: numero((enviados[it.id] || {}).cantidad) }));
  const errores = [];
  if (entregar) {
    if (!campos.ne_fecha) errores.push('Indique la fecha de entrega.');
    if (!campos.ne_entregado_a) errores.push('Indique a quién se entrega.');
    if (!items.some((it) => it.cantidad > 0)) errores.push('Indique la cantidad entregada de al menos un ítem.');
    items.forEach((it) => {
      if (it.cantidad > Number(it.original.recibido)) {
        errores.push(`Ítem ${it.original.nro}: no se puede entregar más de lo recibido (${fmt.cantidad(it.original.recibido)} ${it.original.unidad}).`);
      }
    });
  }
  await db.transaccion(async (c) => {
    await procesoModel.actualizar(c, p.id, campos);
    for (const it of items) {
      await c.query('UPDATE proceso_items SET ne_cantidad=$1 WHERE id=$2 AND proceso_id=$3', [it.cantidad, it.id, p.id]);
    }
    if (entregar && !errores.length) {
      if (!p.ne_numero) {
        const gestion = fmt.gestionActual();
        const nro = await correlativo.siguiente(c, p.unidad_id, 'NOTA_ENTREGA', gestion);
        await procesoModel.actualizar(c, p.id, { ne_numero: nro, ne_gestion: gestion });
      }
      await procesoModel.firmar(c, p.id, 'NOTA_ENTREGA', 'ENTREGADO', u, ctx);
      await formularioModel.congelarDocumento(c, p.id, 'NOTA_ENTREGA');
      await procesoModel.transicion(c, p.id, 'EN_ALMACEN', 'CERRADO', u.id, `Nota de entrega emitida: material entregado a ${campos.ne_entregado_a}. Proceso cerrado`, '', ctx);
    }
  });
  if (errores.length) throw new ErrorValidacion(errores);
  return entregar ? 'Nota de entrega emitida. Proceso cerrado.' : 'Nota de entrega guardada.';
}

// ===================== Solicitud de faltantes =====================
// Compras genera una nueva solicitud (siguiente correlativo) con lo que el proveedor no entregará.
// Queda en FALTANTES_POR_CONFIRMAR hasta que el solicitante la confirme o la ajuste.
async function generarFaltantes(u, p, d, ctx) {
  const faltantes = p.faltantes;
  const codigoOrigen = fmt.codigoRequerimiento(p);
  const sel = p.seleccionada;
  const factor = p.moneda === 'USD' ? Number(p.tipo_cambio) : 1;
  const estimado = sel ? faltantes.reduce((acc, it) => acc + (sel.precios[it.id] || 0) * factor * it.saldo, 0) : 0;
  const detalle = listaFaltantes(faltantes.map((it) => ({
    nro: it.nro, descripcion: it.descripcion, cant: it.saldo, unidad: it.unidad, motivo: it.faltante_motivo,
  })));
  const gestion = fmt.gestionActual();
  const nuevo = await db.transaccion(async (c) => {
    const nro = await correlativo.siguiente(c, p.unidad_id, 'REQUERIMIENTO', gestion);
    const codigo = fmt.codigoRequerimiento({ sigla: p.sigla, nro_requerimiento: nro });
    const oc = p.oc_numero ? ` (O.C. ${fmt.codigoOc(p)})` : '';
    const { rows } = await c.query(
      `INSERT INTO procesos (unidad_id, gestion, nro_requerimiento, estado, tipo_solicitud, solicitante_id, area_id,
         departamento_id, fecha_solicitud, prioridad, requiere_oc, existe_stock, monto_estimado, motivo, area_receptora,
         comentarios, proceso_origen_id)
       VALUES ($1,$2,$3,'FALTANTES_POR_CONFIRMAR',$4,$5,$6,$7,$8,$9,$10,FALSE,$11,$12,$13,$14,$15) RETURNING id`,
      [p.unidad_id, gestion, nro, p.tipo_solicitud, p.solicitante_id, p.area_id, p.departamento_id, fmt.hoy(),
        p.prioridad, p.requiere_oc, estimado > 0 ? Math.round(estimado * 100) / 100 : p.monto_estimado,
        p.motivo, p.area_receptora, `Ítems que el proveedor no entregó en ${codigoOrigen}${oc}.`, p.id],
    );
    const id = rows[0].id;
    for (const [i, it] of faltantes.entries()) {
      await c.query(
        `INSERT INTO proceso_items (proceso_id, nro, descripcion, nro_parte, cantidad, unidad, destino, observaciones,
           especificaciones, proveedor_sugerido, contacto, item_origen_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id, i + 1, it.descripcion, it.nro_parte, it.saldo, it.unidad, it.destino, it.observaciones,
          it.especificaciones, it.proveedor_sugerido, it.contacto, it.id],
      );
    }
    await procesoModel.evento(c, id, u.id, `Solicitud de faltantes generada desde ${codigoOrigen}`,
      `${detalle}\nNo requiere nueva revisión presupuestaria: al confirmarla pasa directo a cotización.`, 'FALTANTES_POR_CONFIRMAR', ctx);
    await procesoModel.evento(c, p.id, u.id, `Solicitud de faltantes generada: ${codigo}`, detalle, null, ctx);
    return { id, codigo };
  });
  return `Solicitud de faltantes ${nuevo.codigo} generada. ${p.solicitante_nombre} debe confirmarla para que pase a cotización.`;
}

// El solicitante confirma la solicitud de faltantes; puede ajustar cantidades o quitar ítems.
// datos.items = { itemId: { cantidad, quitar } }, datos.comentarios
async function confirmarFaltantes(u, p, d, ctx) {
  const enviados = d.items || {};
  const items = p.items.map((it) => {
    const x = enviados[it.id] || {};
    return { id: it.id, nro: it.nro, quitar: bool(x.quitar), cantidad: numero(x.cantidad) };
  });
  const errores = [];
  const quedan = items.filter((it) => !it.quitar);
  if (!quedan.length) errores.push('Debe quedar al menos un ítem. Si ya no necesita nada, anule la solicitud.');
  quedan.forEach((it) => { if (!(it.cantidad > 0)) errores.push(`Ítem ${it.nro}: la cantidad debe ser mayor a cero.`); });
  if (errores.length) throw new ErrorValidacion(errores);

  const comentarios = texto(d.comentarios, 4000);
  await db.transaccion(async (c) => {
    for (const it of items.filter((x) => x.quitar)) {
      await c.query('DELETE FROM proceso_items WHERE id=$1 AND proceso_id=$2', [it.id, p.id]);
    }
    for (const [i, it] of quedan.entries()) {
      await c.query('UPDATE proceso_items SET cantidad=$1, nro=$2 WHERE id=$3 AND proceso_id=$4', [it.cantidad, i + 1, it.id, p.id]);
    }
    await procesoModel.actualizar(c, p.id, { fecha_solicitud: fmt.hoy(), ...(comentarios ? { comentarios } : {}) });
    await procesoModel.firmar(c, p.id, documentoSolicitud(p), 'SOLICITADO', u, ctx);
    await formularioModel.congelarDocumento(c, p.id, documentoSolicitud(p));
    const quitados = items.filter((x) => x.quitar).length;
    await procesoModel.transicion(c, p.id, 'FALTANTES_POR_CONFIRMAR', 'EN_COTIZACION', u.id,
      'Solicitud de faltantes confirmada: pasa directo a cotización (sin nueva revisión presupuestaria)',
      quitados ? `Se quitaron ${quitados} ítem(s).` : '', ctx);
  });
  return 'Solicitud de faltantes confirmada. Pasa directo a Compras para cotizar.';
}

async function confirmarEntrega(u, p, d, ctx) {
  await db.transaccion(async (c) => {
    await procesoModel.firmar(c, p.id, 'NOTA_ENTREGA', 'RECIBIDO', u, ctx);
    await procesoModel.evento(c, p.id, u.id, 'Solicitante confirmó la recepción del material', '', null, ctx);
  });
  return 'Recepción confirmada.';
}

// bandera: clave de calcularAcciones que habilita la acción.
// soloEnLinea: aprobaciones y decisiones. Por decisión del negocio requieren internet: la app no las pone en la
// cola sin conexión y la sincronización (/sync/push) las rechaza. Ver docs/APP_MOVIL.md.
const ACCIONES = {
  anular: { bandera: 'anular', ejecutar: anular },
  aprobarSolicitud: { bandera: 'aprobarSolicitud', soloEnLinea: true, ejecutar: aprobarSolicitud },
  guardarCuadro: { bandera: 'editarCuadro', ejecutar: guardarCuadro },
  desbloquear: { bandera: 'desbloquear', soloEnLinea: true, ejecutar: desbloquear },
  aprobarCuadro: { bandera: 'aprobarCuadro', soloEnLinea: true, ejecutar: aprobarCuadro },
  guardarOc: { bandera: 'editarOc', ejecutar: guardarOc },
  autorizarOc: { bandera: 'autorizarOc', soloEnLinea: true, ejecutar: autorizarOc },
  seguimiento: { bandera: 'seguimiento', ejecutar: seguimiento },
  cerrarServicio: { bandera: 'cerrarServicio', ejecutar: cerrarServicio },
  guardarRecepcion: { bandera: 'editarRecepcion', ejecutar: guardarRecepcion },
  entrega: { bandera: 'entrega', ejecutar: entrega },
  confirmarEntrega: { bandera: 'confirmarEntrega', ejecutar: confirmarEntrega },
  generarFaltantes: { bandera: 'generarFaltantes', soloEnLinea: true, ejecutar: generarFaltantes },
  confirmarFaltantes: { bandera: 'confirmarFaltantes', ejecutar: confirmarFaltantes },
};

const ACCIONES_SOLO_EN_LINEA = Object.keys(ACCIONES).filter((k) => ACCIONES[k].soloEnLinea);

// Carga el proceso, verifica visibilidad, estado esperado y permiso, y ejecuta la acción.
// datos puede ser una función (proceso) => datos, para traducir referencias (p. ej. uuid de ítems) con el proceso cargado.
// ctx = { origen: 'WEB' | 'MOVIL', fechaCliente, estadoEsperado }
async function ejecutar(usuario, procesoId, nombre, datos = {}, ctx = {}) {
  const def = ACCIONES[nombre];
  if (!def) throw new Error(`Acción desconocida: ${nombre}`);
  const id = Number(procesoId);
  if (!Number.isInteger(id) || id <= 0) throw new ErrorNoEncontrado();
  const proceso = await procesoModel.obtenerCompleto(id);
  if (!proceso) throw new ErrorNoEncontrado();
  if (!procesoModel.puedeVer(usuario, proceso)) throw new ErrorSinAcceso();
  if (ctx.estadoEsperado && ctx.estadoEsperado !== proceso.estado) {
    throw new ErrorFlujo(`El proceso ya no está en "${(C.ESTADOS[ctx.estadoEsperado] || {}).nombre || ctx.estadoEsperado}"; `
      + `ahora está en "${(C.ESTADOS[proceso.estado] || {}).nombre || proceso.estado}".`);
  }
  if (!calcularAcciones(usuario, proceso)[def.bandera]) throw new ErrorNoDisponible();
  const d = (typeof datos === 'function' ? datos(proceso) : datos) || {};
  const mensaje = await def.ejecutar(usuario, proceso, d, { origen: 'WEB', ...ctx });
  return { mensaje, procesoId: proceso.id };
}

module.exports = { ACCIONES, ACCIONES_SOLO_EN_LINEA, ejecutar };
