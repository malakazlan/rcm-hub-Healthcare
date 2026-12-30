import {
  defineOperation,
  documentKinds,
  permissionOfReferenceDocument,
  permissionOfRestrictedKind,
  restrictedKinds,
  type Operation,
} from '@rcm/catalogue';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import * as z from 'zod';
import { downloadCauses, downloads, ticketText } from './download.ts';
import { resolveFlag, viewFlags } from './flags.ts';
import { listHolds, namesItsScope, setHold } from './holds.ts';
import { decideKind } from './kinds.ts';
import { masks } from './masks.ts';
import { pageImages, type OfPage, type PageView } from './pages.ts';
import { listParts, openPart, type OfPart } from './part.ts';
import type { UploadPorts } from './ports.ts';
import { giveUpFile, listRemovals, removePart, restorePart, type OfRemoval } from './removal.ts';
import { lengthen, listDue, listPeriods } from './retention.ts';
import { chunkText, uploads } from './uploads.ts';

/** 200 MB: the most that a file may hold. */
const mostBytes = 209_715_200;

/** What is the same for each. Lists of their own: a registry freezes what it is given. */
const shared = () =>
  ({
    context: 'files',
    permission: 'file.upload',
    callers: ['session'],
    runsIn: ['active'],
    freshness: 'none',
    activity: true,
    proof: 'none',
    secondPerson: 'none',
    locks: [],
    tableUses: 'unbounded',
    access: [],
    ports: [],
    agentText: [],
    inverse: 'none',
    agent: 'never',
    limit: 'none',
  }) satisfies Partial<Operation>;

/** What each operation of an upload that is there names. */
interface Named {
  practice: string;
  upload: string;
}
const named = { practice: z.uuid(), upload: z.uuid() };
const targetOf = ({ practice, upload }: Named) => ({
  practices: [practice],
  records: [{ type: 'upload', id: upload }],
});

/**
 * What may open a document of some kind. Which of them opens the one that is asked for is
 * decided by its gate in the database, which row by row asks for that one alone (FR-P4-130).
 */
const opensSome = (): { anyOf: [string, string, ...string[]] } => ({
  anyOf: [
    'file.view',
    permissionOfRestrictedKind.fee_schedule,
    permissionOfRestrictedKind.coverage_answer,
    permissionOfReferenceDocument,
  ],
});
/** The states in which a document is shown at all. */
const shownState = z.enum(['waiting', 'reading', 'ready', 'needs_attention', 'failed']);
/** What a list says of a document. No file name: it can name a patient. */
const listedPart = {
  id: z.uuid(),
  practice: z.uuid().nullable(),
  kind: z.enum(documentKinds).nullable(),
  restricted_kind: z.enum(restrictedKinds).nullable(),
  state: shownState,
  reason: z.string().nullable(),
  page_count: z.int().nullable(),
  received_at: z.iso.datetime(),
  origin: z.string(),
};
const partTarget = ({ practice, part }: OfPart) =>
  practice === null
    ? { firm: true as const }
    : { practices: [practice], records: [{ type: 'part', id: part }] };

const pageTarget = ({ practice, page }: OfPage) =>
  practice === null
    ? { firm: true as const }
    : { practices: [practice], records: [{ type: 'page', id: page }] };

/** A firm that is suspended still sees how long it keeps what, and holds it back. */
const alsoSuspended = ['active', 'suspended_contract', 'suspended_security'] as const;

/** For how many years a kind of document may be kept (FR-P4-024). */
const years = z.int().min(1).max(10);

const ofPage = { practice: z.uuid().nullable(), page: z.uuid() };
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

const ofPart = { practice: z.uuid().nullable(), part: z.uuid() };
const placeTarget = ({ practice }: { practice: string | null }) =>
  practice === null ? { firm: true as const } : { practices: [practice] };
const eightHex = z.string().regex(/^[0-9a-f]{8}$/);

const removalTarget = ({ practice, removal }: OfRemoval) =>
  practice === null
    ? { firm: true as const }
    : { practices: [practice], records: [{ type: 'removal', id: removal }] };

/** A mask covers the whole page or one area of it, in whole points of the page as it is seen. */
const covering = {
  whole_page: z.boolean(),
  area: z
    .strictObject({
      left: z.int().min(0),
      top: z.int().min(0),
      width: z.int().min(1),
      height: z.int().min(1),
    })
    .nullable(),
};
const coversOne = ({ whole_page, area }: { whole_page: boolean; area: object | null }): boolean =>
  whole_page === (area === null);
/** Why a page is masked. */
const maskReason = z.enum(['cheque', 'card']);
const ofMask = { ...ofPage, mask: z.uuid() };
/** What is the same for each act on a mask. */
const maskChange = () => ({
  ...shared(),
  kind: 'change' as const,
  permission: 'file.classify.confirm',
  target: pageTarget,
  idempotency: 'client_key' as const,
  output: z.object({ mask: z.uuid(), mask_state: z.enum(['proposed', 'in_force']) }),
});

/** Why a document is taken out of use. */
const removalReason = z.enum(['wrong_practice', 'wrong_patient', 'uploaded_by_mistake']);

const flagKinds = ['hidden_or_differing_text', 'several_patients', 'failed_validation'] as const;
const flagSources = [
  ...['page_analysis', 'embedded_text_comparison'],
  ...['other_patient_scan', 'validation'],
] as const;
const flagDecisions = [
  'split_per_patient',
  'covers_one_patient',
  'confirmed_against_image',
] as const;

/**
 * The operations by which files come in, are checked and are read, documents are opened, sorted,
 * taken out of use, brought back and taken away, what their pages show is covered, and it is said
 * how long they are kept.
 */
export function fileOperations(ports: UploadPorts): readonly unknown[] {
  const handle = uploads(ports);
  const download = downloads(ports);
  const mask = masks(ports);
  const pages = pageImages(ports);
  return [
    defineOperation({
      ...shared(),
      name: 'file.upload.begin',
      kind: 'change',
      target: ({ practice }) => ({ practices: [practice] }),
      idempotency: 'client_key',
      input: z.strictObject({
        practice: z.uuid(),
        declared_size: z.int().min(1).max(mostBytes),
      }),
      output: z.object({
        outcome: z.enum(['begun', 'refused']),
        upload: z.uuid().optional(),
        expires_at: z.iso.datetime().optional(),
        reason: z.literal('storage_full').optional(),
      }),
      audit: { action: 'file.upload.begun' },
      handler: (input, context: HandlerContext) => handle.begin(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'file.upload.chunk',
      kind: 'change',
      target: targetOf,
      idempotency: 'client_key',
      input: z.strictObject({
        ...named,
        offset: z
          .int()
          .min(0)
          .max(mostBytes - 1),
        // The bytes as base64: the key of a change stands for an input that JSON can carry.
        bytes: z.string().max(chunkText.mostLength).refine(chunkText.isRight),
      }),
      output: z.object({
        outcome: z.enum(['stored', 'cancelled', 'expired']),
        bytes_stored: z.int().optional(),
        reason: z.literal('over_declared_size').optional(),
      }),
      audit: { none: 'upload_chunk' },
      handler: (input, context: HandlerContext) => handle.chunk(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'file.upload.view',
      kind: 'read',
      target: targetOf,
      idempotency: 'none',
      input: z.strictObject(named),
      output: z.object({
        state: z.enum(['open', 'complete', 'expired', 'cancelled']),
        bytes_stored: z.int(),
        declared_size: z.int(),
        expires_at: z.iso.datetime(),
        received_file: z.uuid().nullable(),
      }),
      audit: { action: 'file.upload.viewed' },
      handler: (input, context: HandlerContext) => handle.view(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'file.upload.complete',
      kind: 'change',
      target: targetOf,
      idempotency: 'client_key',
      input: z.strictObject({
        ...named,
        file_name: z
          .string()
          .min(1)
          .max(255)
          // What the database cannot hold: half a character, and the character of nought.
          .refine((name) => name.isWellFormed() && !name.includes('\0')),
      }),
      output: z.object({
        outcome: z.enum(['received', 'duplicate', 'not_accepted', 'expired']),
        received_file: z.uuid().optional(),
        /** Of a duplicate, for one who holds the practice of the earlier file. */
        received_at: z.iso.datetime().optional(),
        by: z.uuid().optional(),
        reason: z.literal('not_demonstration_file').optional(),
      }),
      audit: { action: 'file.received' },
      handler: (input, context: HandlerContext) => handle.complete(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'file.upload.cancel',
      kind: 'change',
      target: targetOf,
      idempotency: 'client_key',
      input: z.strictObject(named),
      output: z.object({ outcome: z.literal('cancelled') }),
      audit: { action: 'file.upload.cancelled' },
      handler: (input, context: HandlerContext) => handle.cancel(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'file.check',
      kind: 'change',
      callers: ['job'],
      // A received file is of the firm: its parts can be of several practices.
      target: () => ({ firm: true }),
      idempotency: 'step_key',
      input: z.strictObject({
        subject: z.strictObject({ kind: z.literal('received_file'), id: z.uuid() }),
      }),
      output: z.object({ outcome: z.enum(['sealed', 'refused']) }),
      audit: { action: 'file.checked' },
      // The check has work outside a transaction, which the one that runs a step in a single
      // transaction cannot do: such a runner has taken a step that is not its own.
      handler: () => {
        ports.logger.warn('file.check.wrong_runner', { op: 'file.check' });
        throw new RefusedWith('conflict');
      },
    }),
    defineOperation({
      ...shared(),
      name: 'file.read',
      kind: 'change',
      callers: ['job'],
      // The step says whose the document is: its functions ask for the practices of the job.
      target: () => ({ firm: true }),
      idempotency: 'step_key',
      input: z.strictObject({
        subject: z.strictObject({ kind: z.literal('part'), id: z.uuid() }),
      }),
      output: z.object({ outcome: z.enum(['ready', 'held']) }),
      audit: { action: 'file.read' },
      // As the check of a file, it has work outside a transaction.
      handler: () => {
        ports.logger.warn('file.read.wrong_runner', { op: 'file.read' });
        throw new RefusedWith('conflict');
      },
    }),
    defineOperation({
      ...shared(),
      name: 'document.open',
      kind: 'read',
      permission: opensSome(),
      target: partTarget,
      idempotency: 'none',
      input: z.strictObject({ practice: z.uuid().nullable(), part: z.uuid() }),
      output: z.object({
        ...listedPart,
        received_file: z.uuid().nullable(),
        number: z.int(),
        is_protected: z.boolean(),
        file_name: z.string().nullable(),
        version: z.int(),
        /** What is known of its kind: who said it, and how sure code was. */
        kind_state: z.enum(['proposed', 'confirmed', 'corrected']).nullable(),
        kind_confidence: z.number().nullable(),
      }),
      audit: { action: 'document.opened' },
      handler: (input, context: HandlerContext) => openPart(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'document.list',
      kind: 'read',
      permission: opensSome(),
      target: placeTarget,
      idempotency: 'none',
      input: z.strictObject({
        // Null for the documents of the firm, which are of no practice.
        practice: z.uuid().nullable(),
        states: z.array(shownState).min(1).optional(),
        kinds: z.array(z.enum(documentKinds)).min(1).optional(),
        /** The last document of the page before. */
        after: z.uuid().optional(),
        limit: z.int().min(1).max(100),
      }),
      output: z.object({ parts: z.array(z.object(listedPart)), count: z.int() }),
      audit: { action: 'document.listed' },
      handler: (input, context: HandlerContext) => listParts(input, context),
    }),
    // The answer comes before the picture: the route draws it when the event is written, since no
    // child is waited for in a transaction.
    defineOperation({
      ...shared(),
      name: 'page.image',
      kind: 'read',
      permission: opensSome(),
      target: pageTarget,
      idempotency: 'none',
      input: z.strictObject(ofPage),
      output: z.object({
        from: z.enum(['cache', 'kept', 'drawn']),
        masked: z.boolean(),
        cache_key: sha256Hex,
        size: z.int().optional(),
        image_hash: sha256Hex.optional(),
        /** For the route in this process: an answer that is JSON holds no function. */
        kept: z.custom<PageView['kept']>().optional(),
        drawing: z.custom<PageView['drawing']>().optional(),
      }),
      audit: { action: 'page.viewed' },
      handler: (input, context: HandlerContext) => pages.image(input, context),
    }),
    // What the route has drawn of a masked page. No session calls it.
    defineOperation({
      ...shared(),
      name: 'page.keep',
      kind: 'system',
      permission: opensSome(),
      callers: ['machine'],
      target: pageTarget,
      idempotency: 'client_key',
      input: z.strictObject({ ...ofPage, version: z.int().min(1), image_hash: sha256Hex }),
      output: z.object({}),
      audit: { action: 'page.image_kept' },
      handler: (input, context: HandlerContext) => pages.keep(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'document.kind.decide',
      kind: 'change',
      permission: 'file.classify.confirm',
      target: partTarget,
      idempotency: 'client_key',
      input: z.strictObject({
        practice: z.uuid().nullable(),
        part: z.uuid(),
        kind: z.enum(documentKinds),
        decision: z.enum(['confirmed', 'corrected']),
      }),
      output: z.object({ kind: z.enum(documentKinds), restricted: z.boolean() }),
      audit: { action: 'document.kind.decided' },
      handler: (input, context: HandlerContext) => decideKind(input, context),
    }),
    // What a person has to look at in the text of a document, and what they say of it (FR-P4-129).
    defineOperation({
      ...shared(),
      name: 'flag.view',
      kind: 'read',
      permission: 'file.view',
      target: ({ practice, part }) => ({
        practices: [practice],
        records: [{ type: 'part', id: part }],
      }),
      idempotency: 'none',
      input: z.strictObject({ practice: z.uuid(), part: z.uuid() }),
      output: z.object({
        flags: z.array(
          z.object({
            id: z.uuid(),
            page: z.uuid().nullable(),
            /** Whole points of the page as it lies after its turn. */
            region: z
              .object({ left: z.int(), top: z.int(), width: z.int(), height: z.int() })
              .nullable(),
            flag_kind: z.enum(flagKinds),
            raised_by: z.enum(flagSources),
            state: z.enum(['open', 'resolved']),
            decision: z.enum(flagDecisions).nullable(),
            resolved_at: z.iso.datetime().nullable(),
          }),
        ),
      }),
      audit: { none: 'flag_view' },
      handler: (input, context: HandlerContext) => viewFlags(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'flag.resolve',
      kind: 'change',
      permission: 'file.classify.confirm',
      target: ({ practice, flag }) => ({
        practices: [practice],
        records: [{ type: 'text_flag', id: flag }],
      }),
      idempotency: 'client_key',
      input: z.strictObject({
        practice: z.uuid(),
        flag: z.uuid(),
        decision: z.enum(flagDecisions),
      }),
      output: z.object({ state: z.literal('resolved') }),
      audit: { action: 'flag.resolved' },
      handler: (input, context: HandlerContext) => resolveFlag(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'retention.lengthen',
      kind: 'change',
      permission: 'file.retention.manage',
      target: () => ({ firm: true }),
      idempotency: 'client_key',
      input: z.strictObject({ kind: z.enum(documentKinds), years }),
      output: z.object({ version: z.int(), was: years }),
      audit: { action: 'retention.changed' },
      handler: (input, context: HandlerContext) => lengthen(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'retention.list',
      runsIn: [...alsoSuspended],
      kind: 'read',
      permission: 'file.retention.manage',
      target: () => ({ firm: true }),
      idempotency: 'none',
      input: z.strictObject({ kind: z.enum(documentKinds).optional() }),
      output: z.object({
        /** What is in force for each kind, and whether two people agreed to it. */
        periods: z.array(z.object({ kind: z.enum(documentKinds), years, confirmed: z.boolean() })),
        versions: z.array(
          z.object({
            kind: z.enum(documentKinds),
            version: z.int(),
            years,
            previous_years: years.nullable(),
            changed_by: z.uuid().nullable(),
            in_force_from: z.iso.datetime().nullable(),
            state: z.enum(['waiting', 'in_force', 'cancelled', 'replaced']),
            confirmed: z.boolean(),
          }),
        ),
      }),
      audit: { none: 'firm_settings_read' },
      handler: (input, context: HandlerContext) => listPeriods(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'retention.due',
      runsIn: [...alsoSuspended],
      kind: 'read',
      permission: { anyOf: ['file.retention.manage', 'file.hold.manage'] },
      target: () => ({ firm: true }),
      idempotency: 'none',
      input: z.strictObject({}),
      output: z.object({
        erasure_runs: z.literal(false),
        kinds: z.array(
          z.object({
            kind: z.enum(documentKinds),
            due: z.int(),
            /** What would be due too and is kept by a hold. */
            held: z.int(),
            /** The first day on which one of those that are due was. */
            oldest_due: z.iso.date().nullable(),
            confirmed: z.boolean(),
          }),
        ),
      }),
      audit: { none: 'firm_settings_read' },
      handler: (input, context: HandlerContext) => listDue(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'hold.set',
      runsIn: [...alsoSuspended],
      kind: 'change',
      permission: 'file.hold.manage',
      target: ({ practice, part }) =>
        practice === undefined
          ? { firm: true }
          : {
              practices: [practice],
              ...(part !== undefined && { records: [{ type: 'part', id: part }] }),
            },
      idempotency: 'client_key',
      input: z
        .strictObject({
          scope: z.enum(['firm', 'practice', 'document']),
          practice: z.uuid().optional(),
          part: z.uuid().optional(),
          reason: z
            .string()
            .min(1)
            .max(500)
            // Words, and what the database can hold of them.
            .refine((text) => /\S/.test(text) && text.isWellFormed() && !text.includes('\0')),
        })
        .refine(namesItsScope),
      output: z.object({ hold: z.uuid() }),
      audit: { action: 'hold.set' },
      handler: (input, context: HandlerContext) => setHold(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'hold.list',
      runsIn: [...alsoSuspended],
      kind: 'read',
      permission: 'file.hold.manage',
      target: ({ practice }) =>
        practice === undefined ? { firm: true } : { practices: [practice] },
      idempotency: 'none',
      input: z.strictObject({
        practice: z.uuid().optional(),
        /** The last hold of the page before. */
        after: z.uuid().optional(),
        limit: z.int().min(1).max(100),
      }),
      output: z.object({
        holds: z.array(
          z.object({
            hold: z.uuid(),
            scope: z.enum(['firm', 'practice', 'document']),
            /** That of the document, for a hold on one. */
            practice: z.uuid().nullable(),
            part: z.uuid().nullable(),
            copied_from: z.uuid().nullable(),
            reason: z.string().nullable(),
            set_by: z.uuid(),
            set_at: z.iso.datetime(),
          }),
        ),
      }),
      audit: { action: 'hold.listed' },
      handler: (input, context: HandlerContext) => listHolds(input, context),
    }),
    // A replay of either tells that it was done and gives neither the ticket nor the file: the
    // rows of a key hold nothing of them. Whoever lost the answer asks for a new ticket.
    defineOperation({
      ...shared(),
      name: 'file.download.ticket',
      kind: 'change',
      permission: 'file.download',
      target: partTarget,
      idempotency: 'client_key',
      input: z.strictObject(ofPart),
      output: z.object({
        outcome: z.enum(['issued', 'refused']),
        ticket: z.string().optional(),
        expires_at: z.iso.datetime().optional(),
        name: z.string().optional(),
        cause: z.enum(downloadCauses).optional(),
      }),
      audit: { action: 'ticket.issued' },
      handler: (input, context: HandlerContext) => download.ticket(input, context),
    }),
    // It names the practice, since `authorize` asks for it before the ticket is looked at.
    defineOperation({
      ...shared(),
      name: 'file.download.take',
      kind: 'change',
      permission: 'file.download',
      target: placeTarget,
      idempotency: 'client_key',
      input: z.strictObject({
        practice: z.uuid().nullable(),
        ticket: z.string().refine(ticketText.isRight),
      }),
      output: z.object({
        outcome: z.enum(['taken', 'refused']),
        part: z.uuid().optional(),
        /** What to withhold, where the bytes are not those that the ticket was issued for. */
        object: z.uuid().optional(),
        name: z.string().optional(),
        content_type: z.string().optional(),
        reference: eightHex.optional(),
        hash_short: eightHex.optional(),
        /** For the route in this process: nothing of it is in an answer that is JSON. */
        bytes: z.custom<AsyncIterable<Uint8Array>>().optional(),
        cause: z.enum(downloadCauses).optional(),
      }),
      audit: { action: 'ticket.used' },
      handler: (input, context: HandlerContext) => download.take(input, context),
    }),
    // What the route finds when it has read the file. No session calls these.
    defineOperation({
      ...shared(),
      name: 'file.download.send',
      kind: 'read',
      permission: 'file.download',
      callers: ['machine'],
      target: partTarget,
      idempotency: 'none',
      input: z.strictObject({
        ...ofPart,
        reference: eightHex,
        hash_short: eightHex,
        size: z.int().min(0),
      }),
      output: z.object({}),
      audit: { action: 'file.downloaded' },
      handler: (input, context: HandlerContext) => download.send(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'file.download.withhold',
      kind: 'system',
      permission: 'file.download',
      callers: ['machine'],
      target: partTarget,
      idempotency: 'client_key',
      input: z.strictObject({ ...ofPart, object: z.uuid() }),
      output: z.object({}),
      audit: { action: 'integrity_failure' },
      handler: (input, context: HandlerContext) => download.withhold(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'part.remove',
      kind: 'change',
      permission: 'file.remove',
      target: partTarget,
      idempotency: 'client_key',
      input: z.strictObject({
        practice: z.uuid().nullable(),
        part: z.uuid(),
        /** The version of the document that the person decided on. */
        version: z.int().min(1),
        reason: removalReason,
      }),
      output: z.object({ removal: z.uuid() }),
      audit: { action: 'part.removed' },
      handler: (input, context: HandlerContext) => removePart(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'part.restore',
      kind: 'change',
      permission: 'file.remove',
      target: removalTarget,
      idempotency: 'client_key',
      input: z.strictObject({ practice: z.uuid().nullable(), removal: z.uuid() }),
      output: z.object({ part: z.uuid(), state: shownState }),
      audit: { action: 'part.restored' },
      handler: (input, context: HandlerContext) => restorePart(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'removal.list',
      kind: 'read',
      permission: 'file.remove',
      target: placeTarget,
      idempotency: 'none',
      input: z.strictObject({
        practice: z.uuid().nullable(),
        limit: z.int().min(1).max(100),
      }),
      output: z.object({
        removals: z.array(
          z.object({
            id: z.uuid(),
            part: z.uuid(),
            practice: z.uuid().nullable(),
            kind: z.enum(documentKinds).nullable(),
            page_count: z.int().nullable(),
            received_at: z.iso.datetime(),
            file_name: z.string().nullable(),
            reason: removalReason,
            removed_at: z.iso.datetime(),
            removed_by: z.uuid(),
          }),
        ),
      }),
      audit: { action: 'removal.listed' },
      handler: (input, context: HandlerContext) => listRemovals(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'file.give_up',
      kind: 'change',
      permission: 'file.remove',
      // A file whose check failed has no document: it is of the practice that it came for.
      target: ({ practice }) => ({ practices: [practice] }),
      idempotency: 'client_key',
      input: z.strictObject({
        practice: z.uuid(),
        received_file: z.uuid(),
        reason: z.literal('failed_file_given_up'),
      }),
      output: z.object({ removal: z.uuid() }),
      audit: { action: 'file.given_up' },
      handler: (input, context: HandlerContext) => giveUpFile(input, context),
    }),
    // One person covers more of a page. To cover less takes two, and no operation here does.
    defineOperation({
      ...maskChange(),
      name: 'mask.mark',
      input: z.strictObject({ ...ofPage, reason: maskReason, ...covering }).refine(coversOne),
      audit: { action: 'mask.marked' },
      handler: (input, context: HandlerContext) => mask.mark(input, context),
    }),
    defineOperation({
      ...maskChange(),
      name: 'mask.confirm',
      input: z.strictObject(ofMask),
      audit: { action: 'mask.confirmed' },
      handler: (input, context: HandlerContext) => mask.confirm(input, context),
    }),
    defineOperation({
      ...maskChange(),
      name: 'mask.correct',
      input: z.strictObject({ ...ofMask, ...covering }).refine(coversOne),
      audit: { action: 'mask.corrected' },
      handler: (input, context: HandlerContext) => mask.correct(input, context),
    }),
    defineOperation({
      ...maskChange(),
      name: 'mask.enlarge',
      input: z.strictObject({ ...ofMask, ...covering }).refine(coversOne),
      audit: { action: 'mask.enlarged' },
      handler: (input, context: HandlerContext) => mask.enlarge(input, context),
    }),
    defineOperation({
      ...shared(),
      name: 'mask.view',
      kind: 'read',
      permission: 'file.classify.confirm',
      target: pageTarget,
      idempotency: 'none',
      input: z.strictObject(ofPage),
      output: z.object({
        masks: z.array(
          z.object({
            id: z.uuid(),
            state: z.enum(['proposed', 'in_force']),
            reason: maskReason,
            ...covering,
            proposed_by_code: z.boolean(),
            confirmed_at: z.iso.datetime().nullable(),
          }),
        ),
      }),
      audit: { action: 'page.masks_viewed' },
      handler: (input, context: HandlerContext) => mask.view(input, context),
    }),
  ];
}
