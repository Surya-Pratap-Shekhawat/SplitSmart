import type { NextRequest } from 'next/server';

import { requireGroupMember, requireUser } from '../../../../../lib/api/auth';
import {
  loadGroupLedgerAndBalances,
  mapSettlementErrorToResponse,
} from '../../../../../lib/api/ledger';
import { apiError, apiOk, parseUuidParam } from '../../../../../lib/api/response';
import {
  SettlementError,
  buildUpiUri,
  simplifyDebtsGreedy,
  simplifyDebtsOptimal,
  type DebtTransfer,
} from '../../../../../lib/settlement';

interface RouteContext {
  params: Promise<{ id: string }>;
}

type SimplificationMode = 'greedy' | 'optimal';

function parseModeParam(
  searchParams: URLSearchParams
): { ok: true; mode: SimplificationMode } | { ok: false; response: Response } {
  const values = searchParams.getAll('mode');
  if (values.length === 0) {
    return { ok: true, mode: 'greedy' };
  }

  if (values.length > 1) {
    return {
      ok: false,
      response: apiError(
        400,
        'VALIDATION_ERROR',
        'Query parameter "mode" must appear only once.'
      ),
    };
  }

  const rawMode = values[0];
  if (rawMode !== 'greedy' && rawMode !== 'optimal') {
    return {
      ok: false,
      response: apiError(
        400,
        'VALIDATION_ERROR',
        'Query parameter "mode" must be "greedy" or "optimal".'
      ),
    };
  }

  return { ok: true, mode: rawMode };
}

export async function GET(
  request: NextRequest,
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

  const modeResult = parseModeParam(request.nextUrl.searchParams);
  if (!modeResult.ok) {
    return modeResult.response;
  }

  const ledgerResult = await loadGroupLedgerAndBalances(auth.supabase, groupId);
  if (!ledgerResult.ok) {
    return ledgerResult.response;
  }

  const { group, members, balances } = ledgerResult.data;
  const memberMap = new Map(members.map((member) => [member.user_id, member]));

  let rawTransfers: DebtTransfer[];
  let nonZeroParticipants: number;
  let fellBackToGreedy: boolean;

  try {
    if (modeResult.mode === 'optimal') {
      const optimal = simplifyDebtsOptimal(balances);
      rawTransfers = optimal.transfers;
      nonZeroParticipants = optimal.nonZeroParticipants;
      fellBackToGreedy = optimal.fellBackToGreedy;
    } else {
      rawTransfers = simplifyDebtsGreedy(balances);
      nonZeroParticipants = balances.filter(
        (balance) => balance.netBalancePaise !== 0
      ).length;
      fellBackToGreedy = false;
    }

    const transfers = rawTransfers.map((transfer) => {
      const sender = memberMap.get(transfer.fromUserId);
      const recipient = memberMap.get(transfer.toUserId);
      const recipientName = recipient?.display_name ?? 'Member';

      return {
        from_user_id: transfer.fromUserId,
        from_display_name: sender?.display_name ?? 'Member',
        to_user_id: transfer.toUserId,
        to_display_name: recipientName,
        amount_paise: transfer.amountPaise,
        upi_uri: buildUpiUri({
          upiId: recipient?.upi_id,
          displayName: recipientName,
          amountPaise: transfer.amountPaise,
          currency: group.currency,
          note: `${group.name} settlement`,
        }),
      };
    });

    return apiOk({
      group_id: group.id,
      currency: group.currency,
      mode: modeResult.mode,
      transfers,
      transfer_count: transfers.length,
      non_zero_participants: nonZeroParticipants,
      fell_back_to_greedy: fellBackToGreedy,
    });
  } catch (error) {
    if (error instanceof SettlementError) {
      return mapSettlementErrorToResponse(error);
    }
    return apiError(
      500,
      'INTERNAL_ERROR',
      'Unable to compute simplified debts.'
    );
  }
}