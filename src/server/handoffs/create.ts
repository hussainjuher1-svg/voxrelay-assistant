/**
 * Phase R1 — filing a ticket.
 *
 * One function so the API route and the dialog machine do exactly the same
 * thing: the handoff row and its outbox row are written in a single
 * transaction, and a volunteered contact is encrypted on the way in.
 */
import type { getDb } from "../../db";
import { handoffs, outbox } from "../../db/schema";
import { encryptContact, hashContact, contactCryptoStatus } from "../crypto/contact";
import { maskContact } from "../assistant/dialog/slots";

export type CreateHandoffInput = {
  conversationId: string;
  reason: string;
  /** volunteered by the user; optional */
  contact?: string | null;
};

export type CreateHandoffResult = {
  id: string;
  contactMasked: string | null;
};

export async function createHandoff(
  db: ReturnType<typeof getDb>,
  input: CreateHandoffInput,
): Promise<CreateHandoffResult> {
  const canEncrypt = contactCryptoStatus().canWrite;
  const contact = input.contact?.trim() ? input.contact.trim() : null;
  const encrypted = contact && canEncrypt ? encryptContact(contact) : null;
  const masked = contact ? maskContact(contact) : null;

  return db.transaction(async (tx) => {
    const rows = await tx
      .insert(handoffs)
      .values({
        conversationId: input.conversationId,
        reason: input.reason,
        status: "open",
        contactEncrypted: encrypted,
        contactHash: contact && canEncrypt ? hashContact(contact) : null,
        contactMasked: masked,
      })
      .returning({ id: handoffs.id });
    const row = rows[0]!;
    await tx.insert(outbox).values({
      kind: "handoff.created",
      payload: {
        ticket: row.id,
        reason: input.reason.slice(0, 200),
        contact: masked,
        conversationId: input.conversationId,
      },
    });
    return { id: row.id, contactMasked: masked };
  });
}
