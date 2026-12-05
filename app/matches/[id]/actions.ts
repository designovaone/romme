'use server';

import { and, desc, eq, sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireSession, jokerCount } from '../../_lib/actions-helpers';
import {
  submitRoundSchema,
  deleteMatchSchema,
  deleteLastRoundSchema,
  matchExtrasSchema,
} from '../../_lib/validation';
import { getDb } from '../../_lib/db';
import { matches, rounds } from '../../_lib/schema';

export type SubmitRoundState = { error: string | null } | undefined;

export async function submitRound(
  _prev: SubmitRoundState,
  formData: FormData
): Promise<SubmitRoundState> {
  await requireSession();

  const parsed = submitRoundSchema.safeParse({
    matchId: formData.get('matchId'),
    roundNumber: formData.get('roundNumber'),
    leftPoints: formData.get('leftPoints'),
    rightPoints: formData.get('rightPoints'),
    winner: formData.get('winner'),
    leftJokers: jokerCount(formData.get('leftJokers')),
    rightJokers: jokerCount(formData.get('rightJokers')),
  });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { error: first?.message ?? 'Ungültige Eingabe.' };
  }

  const { matchId, roundNumber, leftPoints, rightPoints, winner, leftJokers, rightJokers } =
    parsed.data;
  const db = getDb();
  const matchRows = await db
    .select({ roundCount: matches.roundCount, status: matches.status })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);
  const m = matchRows[0];
  if (!m) return { error: 'Partie nicht gefunden.' };
  if (m.status === 'complete') return { error: 'Partie ist bereits beendet.' };
  if (roundNumber > m.roundCount) {
    return { error: 'Rundenzahl überschreitet das Maximum dieser Partie.' };
  }

  // Round numbers must stay contiguous: MatchClient derives the next round as
  // rounds.length + 1, so a gap would make it collide with an existing round
  // forever after. Before deleteLastRound existed this was self-enforcing —
  // rounds were append-only, so a stale client could only ever send a number
  // that was too LOW, which the unique index caught below. Deletion inverts
  // that: a stale client can now send one that is too HIGH, which nothing else
  // would stop.
  const maxRows = await db
    .select({ max: sql<number>`COALESCE(MAX(${rounds.roundNumber}), 0)::int` })
    .from(rounds)
    .where(eq(rounds.matchId, matchId));
  const nextExpected = (maxRows[0]?.max ?? 0) + 1;
  if (roundNumber !== nextExpected) {
    return { error: 'Der Stand hat sich geändert. Bitte Seite neu laden.' };
  }

  const dealer = ((roundNumber - 1) % 2) as 0 | 1;

  try {
    await db.insert(rounds).values({
      matchId,
      roundNumber,
      leftPoints,
      rightPoints,
      winner,
      dealer,
      leftJokers,
      rightJokers,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('rounds_match_round_uniq') || msg.includes('duplicate')) {
      return {
        error:
          'Diese Runde wurde bereits gespeichert. Bitte Seite neu laden.',
      };
    }
    return { error: 'Speichern fehlgeschlagen. Bitte erneut versuchen.' };
  }

  // A partie is dated by when its first round is saved, not when "start" was
  // tapped. Otherwise a partie started and left empty is resumed days later
  // and lists under the old date (happened: started 14 Nov, played 4 Dec).
  if (roundNumber === 1) {
    await db
      .update(matches)
      .set({ playedAt: sql`now()` })
      .where(eq(matches.id, matchId));
  }

  // Complete on the number of rounds that actually exist, not on the round
  // number this request happened to carry. If a gap ever did slip through, the
  // match stays in_progress and remains fixable via delete/edit, instead of
  // locking as 'complete' with a missing round and no recovery path.
  const countRows = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(rounds)
    .where(eq(rounds.matchId, matchId));
  if ((countRows[0]?.n ?? 0) >= m.roundCount) {
    await db
      .update(matches)
      .set({ status: 'complete' })
      .where(eq(matches.id, matchId));
  }

  revalidatePath(`/matches/${matchId}`);
  revalidatePath('/');
  return { error: null };
}

// Deleting a round is deliberately narrow: only the most recent one, and only
// while the partie is still in progress. Deleting from the middle would leave a
// hole, and MatchClient's `rounds.length + 1` would then collide with an
// existing round number forever after. Last-only keeps the numbering
// contiguous and the dealer parity ((roundNumber - 1) % 2) intact.
//
// Accepted consequence: a partie auto-completes the moment its final round is
// submitted, so the final round can never be deleted — only its numbers
// edited, via the completed view's "Bearbeiten" link.
export async function deleteLastRound(
  formData: FormData
): Promise<{ error: string | null }> {
  await requireSession();

  const parsed = deleteLastRoundSchema.safeParse({
    matchId: formData.get('matchId'),
    roundId: formData.get('roundId'),
  });
  if (!parsed.success) {
    return { error: 'Ungültige Eingabe.' };
  }

  const { matchId, roundId } = parsed.data;
  const db = getDb();

  const matchRows = await db
    .select({ status: matches.status })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);
  const m = matchRows[0];
  if (!m) return { error: 'Partie nicht gefunden.' };
  if (m.status === 'complete') return { error: 'Partie ist bereits beendet.' };

  // MAX(round_number) is the source of truth for "the last round" — the id the
  // client sent only says which round it *meant*. If the other device has
  // added a round since this screen rendered, the two disagree and we refuse
  // rather than silently deleting a round this user never saw.
  const lastRows = await db
    .select({ id: rounds.id })
    .from(rounds)
    .where(eq(rounds.matchId, matchId))
    .orderBy(desc(rounds.roundNumber))
    .limit(1);
  const last = lastRows[0];
  if (!last) return { error: 'Es gibt keine Runde zum Löschen.' };
  if (last.id !== roundId) {
    return {
      error:
        'Nur die zuletzt erfasste Runde kann gelöscht werden. Bitte Seite neu laden.',
    };
  }

  // Every guard above is repeated inside the statement itself, so correctness
  // never depends on the gap between checking and acting. (neon-http has no
  // interactive transactions, so this has to be one statement.) eq(rounds.id)
  // pins the target; the MAX subquery can only ever refuse, never redirect the
  // delete to a different row.
  let deleted: { id: string }[];
  try {
    deleted = await db
      .delete(rounds)
      .where(
        and(
          eq(rounds.id, roundId),
          eq(rounds.matchId, matchId),
          sql`${rounds.roundNumber} = (SELECT MAX(r2.round_number) FROM ${rounds} AS r2 WHERE r2.match_id = ${matchId}::uuid)`,
          sql`EXISTS (SELECT 1 FROM ${matches} AS m2 WHERE m2.id = ${matchId}::uuid AND m2.status = 'in_progress')`
        )
      )
      .returning({ id: rounds.id });
  } catch {
    return { error: 'Löschen fehlgeschlagen. Bitte erneut versuchen.' };
  }

  if (deleted.length === 0) {
    return { error: 'Der Stand hat sich geändert. Bitte Seite neu laden.' };
  }

  revalidatePath(`/matches/${matchId}`);
  revalidatePath(`/matches/${matchId}/edit`);
  revalidatePath('/');
  return { error: null };
}

export async function updateMatchExtras(
  formData: FormData
): Promise<{ error: string | null }> {
  await requireSession();

  const parsed = matchExtrasSchema.safeParse({
    matchId: formData.get('matchId'),
    startJoker: formData.get('startJoker'),
  });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { error: first?.message ?? 'Ungültige Eingabe.' };
  }

  const { matchId, startJoker } = parsed.data;
  const db = getDb();
  const updated = await db
    .update(matches)
    .set({ startJoker })
    .where(eq(matches.id, matchId))
    .returning({ id: matches.id });
  if (updated.length === 0) return { error: 'Partie nicht gefunden.' };

  revalidatePath(`/matches/${matchId}`);
  revalidatePath(`/matches/${matchId}/edit`);
  revalidatePath('/');
  return { error: null };
}

export async function discardMatch(
  formData: FormData
): Promise<{ error: string } | never> {
  await requireSession();
  const parsed = deleteMatchSchema.safeParse({
    matchId: formData.get('matchId'),
  });
  if (!parsed.success) {
    return { error: 'Partie konnte nicht verworfen werden.' };
  }
  const db = getDb();
  try {
    await db.delete(matches).where(eq(matches.id, parsed.data.matchId));
  } catch {
    return { error: 'Partie konnte nicht verworfen werden.' };
  }
  revalidatePath('/');
  redirect('/');
}
