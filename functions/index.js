const { onCall, HttpsError } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
admin.initializeApp();
const db = admin.firestore();
const FV = admin.firestore.FieldValue;
const isAdmin = async (uid) => !!uid && (await db.doc('admins/' + uid).get()).exists;
const needAdmin = async (req) => { if (!(await isAdmin(req.auth && req.auth.uid))) throw new HttpsError('permission-denied', 'Admins only'); };
const rid = (p) => p + '-' + Math.random().toString(36).slice(2, 12).toUpperCase();

// Buy: premium price + auto key delivery OR manual (pending) order
exports.buy = onCall(async (req) => {
  const uid = req.auth && req.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Please login');
  const data = req.data || {};
  const { productId, pkgId } = data;
  const qty = Math.max(1, Math.min(20, parseInt(data.qty) || 1));
  return db.runTransaction(async (t) => {
    const uref = db.doc('users/' + uid), pref = db.doc('products/' + productId), lref = db.doc('leaders/' + uid);
    const [us, ps, ls] = await Promise.all([t.get(uref), t.get(pref), t.get(lref)]);
    if (!us.exists || !ps.exists) throw new HttpsError('not-found', 'Not found');
    const p = ps.data(), u = us.data();
    if (p.maint || p.active === false) throw new HttpsError('failed-precondition', 'Product unavailable');
    const pk = (p.packages || []).find((x) => x.id === pkgId);
    if (!pk) throw new HttpsError('not-found', 'Package not found');
    const unit = u.premium && Number(pk.prem) > 0 ? Number(pk.prem) : Number(pk.price);
    const total = unit * qty, manual = pk.type === 'manual';
    let docs = [];
    if (!manual) {
      const ks = await t.get(db.collection('keys').where('productId', '==', productId).where('pkg', '==', pkgId).where('used', '==', false).limit(qty));
      if (ks.size < qty) throw new HttpsError('failed-precondition', 'Out of stock');
      docs = ks.docs;
    }
    if (u.balance < total) throw new HttpsError('failed-precondition', 'Insufficient balance. Please add funds.');
    const codes = docs.map((d) => d.data().code);
    const oref = db.collection('orders').doc();
    docs.forEach((d) => t.update(d.ref, { used: true, orderId: oref.id, userId: uid }));
    t.set(oref, { ref: rid('ORD'), userId: uid, userName: u.name, userEmail: u.email, productId, productName: p.name, label: pk.label, price: total, qty, codes, status: manual ? 'pending' : 'completed', manual, instr: p.instr || '', tg: p.tg || '', created: FV.serverTimestamp() });
    t.update(uref, { balance: FV.increment(-total), spent: FV.increment(total), orders: FV.increment(1) });
    const mo = new Date().toISOString().slice(0, 7), lo = ls.exists ? ls.data() : {}, same = lo.month === mo;
    t.set(lref, { name: u.name, photo: u.photo || '', spent: (u.spent || 0) + total, month: mo, monthSpent: (same ? lo.monthSpent : 0) + total, monthOrders: (same ? (lo.monthOrders || 0) : 0) + 1 });
    return { codes, pending: manual };
  });
});

// Admin: complete an order (with delivery details) or set it back to pending
exports.orderAction = onCall(async (req) => {
  await needAdmin(req);
  const { id, action, delivery } = req.data || {};
  const ref = db.doc('orders/' + id), s = await ref.get();
  if (!s.exists) throw new HttpsError('not-found', 'Order not found');
  if (action === 'complete') {
    const u = { status: 'completed', completed: FV.serverTimestamp() };
    if (delivery) u.codes = [String(delivery)];
    await ref.update(u);
  } else if (action === 'pending') await ref.update({ status: 'pending' });
  else throw new HttpsError('invalid-argument', 'Bad action');
  return { ok: true };
});

exports.setPremium = onCall(async (req) => {
  await needAdmin(req);
  await db.doc('users/' + req.data.uid).update({ premium: !!req.data.premium });
  return { ok: true };
});

exports.depositAction = onCall(async (req) => {
  await needAdmin(req);
  const { id, action } = req.data;
  await db.runTransaction(async (t) => {
    const dref = db.doc('deposits/' + id), d = await t.get(dref);
    if (!d.exists || d.data().status !== 'pending') throw new HttpsError('failed-precondition', 'Already handled');
    if (action === 'approve') {
      const trx = d.data().trx;
      if (trx) {
        const dup = await t.get(db.collection('deposits').where('trx', '==', trx).where('status', '==', 'approved').limit(1));
        if (!dup.empty) throw new HttpsError('failed-precondition', 'This Transaction ID was already approved');
      }
      t.update(db.doc('users/' + d.data().userId), { balance: FV.increment(d.data().amount) });
      t.update(dref, { status: 'approved' });
    } else t.update(dref, { status: 'rejected' });
  });
  return { ok: true };
});

exports.adjustBalance = onCall(async (req) => {
  await needAdmin(req);
  await db.doc('users/' + req.data.uid).update({ balance: FV.increment(Number(req.data.amount) || 0) });
  return { ok: true };
});

exports.createAdmin = onCall(async (req) => {
  await needAdmin(req);
  const { name, email, password } = req.data || {};
  if (!name || !email || !password || String(password).length < 6) throw new HttpsError('invalid-argument', 'Name, email and password (min 6 chars) required');
  let u;
  try { u = await admin.auth().createUser({ email: String(email).trim().toLowerCase(), password: String(password), displayName: name }); }
  catch (e) { throw new HttpsError('already-exists', e.message); }
  await db.doc('users/' + u.uid).set({ name, email: u.email, phone: '', balance: 0, spent: 0, orders: 0, created: FV.serverTimestamp() });
  await db.doc('admins/' + u.uid).set({ email: u.email, name, created: FV.serverTimestamp() });
  return { ok: true };
});

exports.removeAdmin = onCall(async (req) => {
  await needAdmin(req);
  if (req.data.uid === req.auth.uid) throw new HttpsError('failed-precondition', 'Cannot remove yourself');
  await db.doc('admins/' + req.data.uid).delete();
  return { ok: true };
});
