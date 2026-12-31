import type { NextRequest } from 'next/server';

import { requireGroupMember, requireUser } from '../../../../../lib/api/auth';
import { loadGroupLedgerAndBalances } from '../../../../../lib/api/ledger';
import { apiOk, parseUuidParam } from '../../../../../lib/api/response';

interface RouteContext {
  params: Promise<{ id: string }>;
}

const ZERO = BigInt(0);

export async function GET(
  _request: NextRequest,
  context: RouteContext
): Promise<Response> {
  const { id } = await context.params;
  const groupIdResult = parseUuidParam(id, 'group id');
  if (!groupIdResult.ok) {
    return groupIdResult.response;
  }

  const auth = await requireUser();
  if (!auth.ok) {
    return auth.response;
  }

  const groupId = groupIdResult.value;
  const membership = await requireGroupMember(
    auth.supabase,
    groupId,
    auth.userId
  );
  if (!membership.ok) {
    return membership.response;
  }

  const ledgerResult = await loadGroupLedgerAndBalances(auth.supabase, groupId);
  if (!ledgerResult.ok) {
    return ledgerResult.response;
  }

  const { group, members, balances } = ledgerResult.data;
  const memberNameMap = new Map(
    members.map((member) => [member.user_id, member.display_name])
  );

  let totalSum = ZERO;
  const responseBalances = balances.map((row) => {
    totalSum += BigInt(row.netBalancePaise);
    return {
      user_id: row.userId,
      display_name: memberNameMap.get(row.userId) ?? 'Member',
      net_balance_paise: row.netBalancePaise,
    };
  });

  return apiOk({
    group_id: group.id,
    currency: group.currency,
    balances: responseBalances,
    total_sum_paise: Number(totalSum),
  });
}