import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import { discardObject } from './discard-object.ts';
import type { UploadPorts } from './ports.ts';

/** In points of the page as it is seen, from its upper left corner. */
interface Area {
  left: number;
  top: number;
  width: number;
  height: number;
}
type Reason = 'cheque' | 'card';
interface Covering {
  whole_page: boolean;
  area: Area | null;
}
interface OfPage {
  /** Null for a document of the firm itself. */
  practice: string | null;
  page: string;
}
interface OfMask extends OfPage {
  mask: string;
}

/** What each function that sets a mask says of it, and of the image that the page let go of. */
interface Settled {
  mask: string;
  reason: Reason;
  whole_page: boolean;
  mask_state: 'proposed' | 'in_force';
  object_practice: string | null;
  /** Null where there was no image, or where it stays. */
  object_token: string | null;
  key_reference: string;
}
interface Shown extends Covering {
  id: string;
  state: 'proposed' | 'in_force';
  reason: Reason;
  proposed_by_code: boolean;
  confirmed_at: Date | null;
}

/** What the database says of an act that it does not do, as an answer to the caller. */
const answers: Readonly<Record<string, 'not_found' | 'conflict'>> = {
  not_found: 'not_found',
  conflict: 'conflict',
  page_mask_area_outside: 'conflict',
  // To cover less of a page than a confirmed mask does takes two people, and of a page whose
  // unmasked images are gone nobody can.
  page_mask_smaller_needs_change_request: 'conflict',
  page_mask_destroyed_page: 'conflict',
};

const told = (error: unknown): unknown => {
  const answer = error instanceof DatabaseError && answers[error.constraint ?? ''];
  return answer ? new RefusedWith(answer) : error;
};
/** Its event. A document of the firm has no practice for it, so the detail names the page. */
const eventOf = (
  { practice, page }: OfPage,
  detail?: Record<string, string | boolean | null>,
): Parameters<HandlerContext['audit']>[0] =>
  practice === null
    ? { detail: { page, ...detail } }
    : { practice, record: { type: 'page', id: page }, ...(detail && { detail }) };

/** The masks that one person may set on a page: each covers more of it than there was. */
export function masks({ store, keys, logger }: UploadPorts) {
  const release = keys.release ?? (() => Promise.resolve({ ok: false, reason: 'unavailable' }));

  async function settled(
    { practice, page, mask: named }: OfPage & { mask?: string },
    [act, ...values]: [act: string, ...values: unknown[]],
    context: HandlerContext,
  ) {
    const [done] = await context
      .query<Settled>(
        `SELECT mask, reason, whole_page, mask_state, object_practice, object_token, key_reference
           FROM files.${act}`,
        [practice, page, ...values],
      )
      .catch((error: unknown) => {
        throw told(error);
      });
    if (done === undefined) throw new Error('a function of the masks gave no row');
    const { mask, reason, whole_page, mask_state } = done;
    // The mask that was named gave way to another one, unless it is the one in force now.
    const replaces = named === undefined || named === mask ? null : named;
    const { object_practice, object_token: objectToken, key_reference: reference } = done;
    if (objectToken !== null) {
      const { firmId: firm, accountId } = context.principal;
      const gone = { firm, practice: object_practice, objectToken, reference };
      // The row says already that it is discarded: what stays of it here nobody opens.
      context.afterCommit(() =>
        discardObject({ store, keys: { release } }, { ...gone, actor: { user: accountId } }).catch(
          (error: unknown) => {
            logger.error('mask.old_image_kept', error);
          },
        ),
      );
    }
    await context.audit(eventOf({ practice, page }, { reason, whole_page, replaces }));
    context.made({ mask, mask_state });
    return { mask, mask_state };
  }

  return {
    /** What code missed. */
    mark: (input: OfPage & Covering & { reason: Reason }, context: HandlerContext) =>
      settled(
        input,
        ['mask_mark($1, $2, $3, $4, $5)', input.reason, input.whole_page, input.area],
        context,
      ),

    /** A proposal of code, as it is, or the mask in force that covers it already. */
    confirm: (input: OfMask, context: HandlerContext) =>
      settled(input, ['mask_confirm($1, $2, $3)', input.mask], context),

    /** Another area in the place of one that code proposed. */
    correct: (input: OfMask & Covering, context: HandlerContext) =>
      settled(
        input,
        ['mask_correct($1, $2, $3, $4, $5)', input.mask, input.whole_page, input.area],
        context,
      ),

    /** More than a mask in force covers. */
    enlarge: (input: OfMask & Covering, context: HandlerContext) =>
      settled(
        input,
        ['mask_enlarge($1, $2, $3, $4, $5)', input.mask, input.whole_page, input.area],
        context,
      ),

    /** What is proposed on a page and what is in force. */
    async view({ practice, page }: OfPage, { query, audit }: HandlerContext) {
      const rows = await query<Shown>(
        `SELECT id, state, reason, whole_page, area, proposed_by_code, confirmed_at
           FROM files.masks_of($1, $2)`,
        [practice, page],
      ).catch((error: unknown) => {
        throw told(error);
      });
      await audit(eventOf({ practice, page }));
      return {
        masks: rows.map(({ confirmed_at, ...row }) => ({
          ...row,
          confirmed_at: confirmed_at?.toISOString() ?? null,
        })),
      };
    },
  };
}
