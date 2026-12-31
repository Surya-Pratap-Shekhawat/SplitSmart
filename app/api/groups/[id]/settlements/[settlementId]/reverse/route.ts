import {
  assertSameOrigin,
  requireGroupMember,
  requireVerifiedUser,
} from '../../../../../../../lib/api/auth';
import {
  apiError,
  apiOk,
  mapPgError,
  parseIdempotencyKey,
  parseRpcEnvelope,
  parseUuidParam,
} from '../../../../../../../lib/api/response';

interface RouteContext {
  params: Promise<{ id: string; settlementId: string }>;
}

interface ReverseSettlementBody {
  reversed_settlement: Record<string, unknown>;
  reversed_at: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function POST(
  request: Request,
  context: RouteContext
): Promise<Response> {
  const csrfError = assertSameOrigin(request);
  if (csrfError) {
    return csrfError;
  }

  const { id, settlementId: rawSettlementId } = await context.params;
  const groupIdResult = parseUuidParam(id, 'Group ID');
  if (!groupIdResult.ok) {
    return groupIdResult.response;
  }

  const settlementIdResult = parseUuidParam(rawSettlementId, 'Settlement ID');
  if (!settlementIdResult.ok) {
    return settlementIdResult.response;
  }

  // Reversal takes no request body, so do not enforce Content-Type: application/json.
  const idempotencyResult = parseIdempotencyKey(request);
  if (!idempotencyResult.ok) {
    return idempotencyResult.response;
  }

  const auth = await requireVerifiedUser();
  if (!auth.ok) {
    return auth.response;
  }

  const membership = await requireGroupMember(
    auth.supabase,
    groupIdResult.value,
    auth.userId
  );
  if (!membership.ok) {
    return membership.response;
  }

  const { data, error } = await auth.supabase.rpc(
    'reverse_settlement_atomic',
    {
      p_group_id: groupIdResult.value,
      p_settlement_id: settlementIdResult.value,
      p_idempotency_key: idempotencyResult.value,
    }
  );

  if (error) {
    return mapPgError(error);
  }

  const envelope = parseRpcEnvelope<ReverseSettlementBody>(data);
  if (
    !envelope ||
    !isPlainRecord(envelope.body.reversed_settlement) ||
    typeof envelope.body.reversed_at !== 'string'
  ) {
    console.error('[RPC_ERROR]', { rpc: 'reverse_settlement_atomic' });
    return apiError(
      500,
      'INTERNAL_ERROR',
      'Unexpected response while reversing the settlement.'
    );
  }

  return apiOk(
    {
      reversed_settlement: envelope.body.reversed_settlement,
      reversed_at: envelope.body.reversed_at,
    },
    envelope.replayed
      ? {
          status: envelope.status,
          headers: { 'X-Idempotent-Replay': 'true' },
        }
      : { status: envelope.status }
  );
}