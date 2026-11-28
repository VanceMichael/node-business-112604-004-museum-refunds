const STATUS = {
  INVALID_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRICE_NOT_CONFIRMED: 409,
  SOLD_OUT: 409,
  DUPLICATE_ENTITLEMENT: 409,
  NOT_ELIGIBLE: 409,
  ITEM_NOT_USABLE: 409,
  GATE_REQUIRED: 409,
  REFUND_IN_PROGRESS: 409,
  AMOUNT_MISMATCH: 409,
  STATE_CONFLICT: 409,
  IDENTITY_MISMATCH: 409,
  SCOPE_MISMATCH: 409,
  MATERIAL_REQUIRED: 422,
  PEER_UNAVAILABLE: 503
};

export class TicketError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'TicketError';
    this.code = code;
    this.status = STATUS[code] || 400;
    this.details = details ?? null;
  }
}

export function fail(code, message, details) {
  throw new TicketError(code, message, details);
}

export function assert(condition, code, message, details) {
  if (!condition) fail(code, message, details);
}
