import { fail } from './errors.mjs';

const HEADER = 'x-actor-id';

/**
 * 身份只从请求头取得，不接受请求体自报角色。角色与所属观众来自静态目录，
 * 因此购买人不能拿复核员的头衔自批资格，代购人也不能冒充同行者。
 */
export function actorOf(catalog, request) {
  const id = request.headers[HEADER];
  if (typeof id !== 'string' || !id) fail('UNAUTHENTICATED', '需要 ' + HEADER + ' 标明办理人');
  const actor = catalog.actor(id);
  if (!actor) fail('UNAUTHENTICATED', '未知办理人：' + id);
  return Object.freeze({ id: actor.id, role: actor.role, personId: actor.personId || null });
}

export function requireRole(actor, roles, message) {
  if (!roles.includes(actor.role)) fail('FORBIDDEN', message || '当前角色无权办理该操作');
  return actor;
}
