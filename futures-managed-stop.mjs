const yes = value => value === true || value === 'true';
const no = value => value === false || value === 'false';

export function isSteppedStop(stop) {
 return stop?.role === 'SL' && (stop.step === 1 || stop.step === 2);
}

export function recordedProtectionLeg(entry, leg) {
 if (!entry || !leg?.id || !['SL', 'TP1', 'TP2', 'TP3'].includes(leg.role)) return false;
 const prefix = entry.algoPrefix || entry.clientPrefix;
 if (!prefix) return false;
 const repaired = typeof leg.clientId === 'string' && leg.clientId.startsWith(prefix + '-') &&
  new RegExp('^R[0-9a-f]{6}-' + leg.role + '$').test(leg.clientId.slice(prefix.length + 1));
 if (leg.step == null) {
  const inherited=leg.adopted===true&&Array.isArray(entry.adoption?.exits)&&entry.adoption.exits.some(
   ref=>ref.role===leg.role&&String(ref.id)===String(leg.id)&&ref.clientId===leg.clientId);
  return inherited||repaired||leg.clientId===`${prefix}-${leg.role}`;
 }
 return isSteppedStop(leg) && !!entry.clientPrefix && (repaired || leg.clientId === `${entry.clientPrefix}-SL${leg.step}`) &&
  leg.reduceOnly === true && Number.isFinite(leg.qty) && leg.qty > 0 &&
  Number.isFinite(leg.triggerPrice) && leg.triggerPrice > 0;
}

// The original STOP closes the entire position. A moved STOP has a fixed
// reduce-only quantity, which may exceed the remainder after another TP.
export function matchesManagedStop(order, stop, remaining = 0) {
 if (!stop?.id || stop.role !== 'SL' || !order || String(order.algoId) !== String(stop.id) ||
     order.clientAlgoId !== stop.clientId || (order.orderType || order.type) !== 'STOP_MARKET') return false;
 if (stop.step == null) return yes(order.closePosition);
 return isSteppedStop(stop) && stop.reduceOnly === true && yes(order.reduceOnly) && no(order.closePosition) &&
  Number(order.triggerPrice) === stop.triggerPrice && Number(order.quantity) === stop.qty &&
  Number.isFinite(stop.qty) && stop.qty > 0 && Number.isFinite(remaining) &&
  remaining >= 0 && stop.qty + 1e-10 >= remaining;
}
