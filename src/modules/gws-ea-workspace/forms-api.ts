/**
 * Host-side Google Forms REST API v1 client. Each request goes through
 * `googleJson` with the host's own OAuth access token in its Authorization
 * header, so credentials never reach a container or an argument list.
 *
 * A leaf module: it imports only shared validation helpers and the host
 * Google JSON transport so any workspace or chat-agent module can use it.
 */
import { hasControlCharacters, isRecord } from '../../gws-ea/validation.js';
import { GoogleApiError, googleJson, type GoogleClientOptions } from '../gws-ea-inbox/gmail-api.js';

export const FORM_MIME_TYPE = 'application/vnd.google-apps.form';
export const FORM_REQUEST_KEY_PROPERTY = 'gws_ea_job_request';

export const MAX_FORM_TEXT_LENGTH = 2_000;
export const MAX_FORM_DESCRIPTION_LENGTH = 10_000;
export const MAX_CHOICE_OPTIONS = 200;
export const MAX_BATCH_REQUESTS = 500;
export const DEFAULT_LIST_RESPONSES_MAX_PAGES = 10;
export const DEFAULT_LIST_RESPONSES_MAX_RESPONSES = 500;
export const MAX_RESPONSES_PAGE_SIZE = 5_000;

export class FormsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormsValidationError';
  }
}

export type GoogleFormQuestionKind =
  'text' | 'paragraph' | 'radio' | 'checkbox' | 'dropdown' | 'scale' | 'date' | 'time';

export type GoogleFormItemKind =
  | GoogleFormQuestionKind
  | 'section'
  | 'text_block'
  | 'question_group'
  | 'file_upload'
  | 'rating'
  | 'image'
  | 'video'
  | 'unknown';

export interface GoogleFormRowQuestion {
  readonly questionId?: string;
  readonly title: string;
  readonly required: boolean;
}

export interface GoogleFormItem {
  readonly itemId: string;
  readonly questionId?: string;
  readonly title: string;
  readonly description: string;
  readonly kind: GoogleFormItemKind;
  readonly required: boolean;
  readonly options?: readonly string[];
  readonly scaleLow?: number;
  readonly scaleHigh?: number;
  readonly scaleLowLabel?: string;
  readonly scaleHighLabel?: string;
  readonly sectionHeader?: boolean;
  readonly includeTime?: boolean;
  readonly includeYear?: boolean;
  readonly duration?: boolean;
  readonly shuffle?: boolean;
  readonly hasOtherOption?: boolean;
  readonly rowQuestions?: readonly GoogleFormRowQuestion[];
}

export interface GoogleForm {
  readonly id: string;
  readonly title: string;
  readonly documentTitle?: string;
  readonly description: string;
  readonly responderUri?: string;
  readonly linkedSheetId?: string;
  readonly isPublished?: boolean;
  readonly isAcceptingResponses?: boolean;
  readonly revisionId?: string;
  readonly items: readonly GoogleFormItem[];
  /** Every user-visible text string across the form (info, items, options, scale labels, alt text, captions, feedback). */
  readonly texts: readonly string[];
  /** Every URL (embedded or structural) and every other string in the raw form payload for complete privacy/link checks. */
  readonly references: readonly string[];
}

export interface GoogleFormAnswer {
  readonly questionId: string;
  readonly questionTitle?: string;
  readonly values: readonly string[];
}

export interface GoogleFormResponse {
  readonly responseId: string;
  readonly createTime?: string;
  readonly lastSubmittedTime?: string;
  readonly respondentEmail?: string;
  readonly answers: readonly GoogleFormAnswer[];
}

export interface GoogleFormResponsesPage {
  readonly responses: readonly GoogleFormResponse[];
  readonly nextPageToken?: string;
  readonly totalReturned: number;
  readonly truncated: boolean;
}

export type FormsApiRequest = Readonly<Record<string, unknown>>;

export interface FormsBatchUpdateOptions {
  readonly requiredRevisionId?: string;
  readonly includeFormInResponse?: boolean;
}

export interface FormsBatchUpdateResult {
  readonly revisionId?: string;
  readonly replies: readonly Record<string, unknown>[];
  readonly form?: GoogleForm;
}

export interface CreateFormInput {
  readonly title: string;
  readonly documentTitle?: string;
  readonly description?: string;
  readonly folder: string;
  readonly requestKey: string;
}

export interface CreateUnpublishedFormInput {
  readonly title: string;
  readonly documentTitle?: string;
}

export interface CreatedUnpublishedForm {
  readonly formId: string;
  readonly revisionId?: string;
}

export interface MoveFormToFolderInput {
  readonly folder: string;
  readonly requestKey: string;
}

export interface SetFormPublishSettingsInput {
  readonly isPublished: boolean;
  readonly isAcceptingResponses: boolean;
}

export interface ListFormResponsesOptions {
  readonly pageSize?: number;
  readonly pageToken?: string;
  readonly maxPages?: number;
  readonly maxResponses?: number;
  readonly filter?: string;
  readonly questionTitles?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

export interface FormsClientOptions extends GoogleClientOptions {
  /**
   * OAuth token provider carrying Drive scope (`https://www.googleapis.com/auth/drive`),
   * used for `www.googleapis.com/drive/v3` requests (`create` folder move / metadata PATCH
   * and `findCreated`). Defaults to `token` when omitted.
   */
  readonly driveToken?: () => Promise<string>;
}

export interface FormsApi {
  create(input: CreateFormInput): Promise<string>;
  createUnpublished(input: CreateUnpublishedFormInput): Promise<CreatedUnpublishedForm>;
  moveToFolder(formId: string, input: MoveFormToFolderInput): Promise<void>;
  setDescription(
    formId: string,
    description: string,
    options?: { readonly requiredRevisionId?: string },
  ): Promise<void>;
  /** Recover a create already attempted; an absent match is not authority to create another. */
  findCreated(requestKey: string): Promise<string | undefined>;
  read(formId: string): Promise<GoogleForm>;
  batchUpdate(
    formId: string,
    requests: readonly FormsApiRequest[],
    options?: FormsBatchUpdateOptions,
  ): Promise<FormsBatchUpdateResult>;
  setPublishSettings(formId: string, input: SetFormPublishSettingsInput): Promise<void>;
  listResponses(formId: string, options?: ListFormResponsesOptions): Promise<GoogleFormResponsesPage>;
}

// ---------------------------------------------------------------------------
// Request-builder input types
// ---------------------------------------------------------------------------

export interface UpdateFormInfoInput {
  readonly title?: string;
  readonly description?: string;
}

export interface AddFormQuestionBase {
  readonly title: string;
  readonly description?: string;
  readonly required?: boolean;
}

export type AddFormQuestionInput =
  | (AddFormQuestionBase & { readonly kind: 'text' })
  | (AddFormQuestionBase & { readonly kind: 'paragraph' })
  | (AddFormQuestionBase & {
      readonly kind: 'radio' | 'checkbox' | 'dropdown';
      readonly options: readonly string[];
      readonly shuffle?: boolean;
      readonly includeOther?: boolean;
    })
  | (AddFormQuestionBase & {
      readonly kind: 'scale';
      readonly low: number;
      readonly high: number;
      readonly lowLabel?: string;
      readonly highLabel?: string;
    })
  | (AddFormQuestionBase & {
      readonly kind: 'date';
      readonly includeTime?: boolean;
      readonly includeYear?: boolean;
    })
  | (AddFormQuestionBase & {
      readonly kind: 'time';
      readonly duration?: boolean;
    });

export interface AddFormSectionInput {
  readonly title: string;
  readonly description?: string;
}

export type UpdateFormQuestionSpec =
  | { readonly kind: 'text'; readonly required?: boolean }
  | { readonly kind: 'paragraph'; readonly required?: boolean }
  | {
      readonly kind: 'radio' | 'checkbox' | 'dropdown';
      readonly options: readonly string[];
      readonly shuffle?: boolean;
      readonly includeOther?: boolean;
      readonly required?: boolean;
    }
  | {
      readonly kind: 'scale';
      readonly low: number;
      readonly high: number;
      readonly lowLabel?: string;
      readonly highLabel?: string;
      readonly required?: boolean;
    }
  | {
      readonly kind: 'date';
      readonly includeTime?: boolean;
      readonly includeYear?: boolean;
      readonly required?: boolean;
    }
  | {
      readonly kind: 'time';
      readonly duration?: boolean;
      readonly required?: boolean;
    };

export interface UpdateFormItemInput {
  readonly itemId?: string;
  readonly index: number;
  readonly title?: string;
  readonly description?: string;
  readonly required?: boolean;
  readonly question?: UpdateFormQuestionSpec;
}

// ---------------------------------------------------------------------------
// Validation helpers (no control-character regex)
// ---------------------------------------------------------------------------

const REQUEST_KEY_PATTERN = /^[A-Za-z0-9_-]{1,100}$/u;
const GOOGLE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/u;
const WRITTEN_URL_PATTERN = /https?:\/\/[^\s<>"'`\\]+/giu;
const TRAILING_URL_PUNCTUATION = /[.,;:!?)\]}*'"]+$/u;

function hasForbiddenMultilineCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code <= 0x001f && code !== 0x0009 && code !== 0x000a) || (code >= 0x007f && code <= 0x009f)) {
      return true;
    }
  }
  return false;
}

function validateSingleLineText(value: string, label: string, maxLength = MAX_FORM_TEXT_LENGTH): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new FormsValidationError(`${label} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new FormsValidationError(`${label} exceeds maximum length of ${maxLength} characters`);
  }
  if (hasControlCharacters(value)) {
    throw new FormsValidationError(`${label} must not contain control characters`);
  }
  return value;
}

function validateOptionalLabel(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new FormsValidationError(`${label} must be a string`);
  }
  if (value.length > MAX_FORM_TEXT_LENGTH) {
    throw new FormsValidationError(`${label} exceeds maximum length of ${MAX_FORM_TEXT_LENGTH} characters`);
  }
  if (hasControlCharacters(value)) {
    throw new FormsValidationError(`${label} must not contain control characters`);
  }
  return value;
}

function validateDescription(value: string, label: string): string {
  if (typeof value !== 'string') {
    throw new FormsValidationError(`${label} must be a string`);
  }
  if (value.length > MAX_FORM_DESCRIPTION_LENGTH) {
    throw new FormsValidationError(`${label} exceeds maximum length of ${MAX_FORM_DESCRIPTION_LENGTH} characters`);
  }
  if (hasForbiddenMultilineCharacters(value)) {
    throw new FormsValidationError(`${label} must not contain control characters`);
  }
  return value;
}

function validateIndex(index: number, label: string): number {
  if (!Number.isInteger(index) || index < 0) {
    throw new FormsValidationError(`${label} must be a non-negative integer`);
  }
  return index;
}

function validateGoogleId(value: string, label: string): string {
  if (typeof value !== 'string' || !GOOGLE_ID_PATTERN.test(value)) {
    throw new FormsValidationError(`${label} is invalid`);
  }
  return value;
}

function validateRequestKey(requestKey: string): string {
  if (typeof requestKey !== 'string' || !REQUEST_KEY_PATTERN.test(requestKey)) {
    throw new FormsValidationError('Invalid form request key');
  }
  return requestKey;
}

function validatePositiveInt(value: number, label: string, max?: number): number {
  if (!Number.isInteger(value) || value < 1 || (max !== undefined && value > max)) {
    const bound = max === undefined ? 'at least 1' : `between 1 and ${max}`;
    throw new FormsValidationError(`${label} must be an integer ${bound}`);
  }
  return value;
}

function assertNoForbiddenMediaKeys(input: object): void {
  const forbidden = ['image', 'imageItem', 'video', 'videoItem', 'sourceUri', 'contentUri', 'youtubeUri'];
  const record = input as Record<string, unknown>;
  for (const key of forbidden) {
    if (record[key] !== undefined) {
      throw new FormsValidationError(`Unsupported media field "${key}" is not allowed`);
    }
  }
}

// ---------------------------------------------------------------------------
// Pure Request Builders
// ---------------------------------------------------------------------------

const CHOICE_TYPE_BY_KIND: Readonly<Record<'radio' | 'checkbox' | 'dropdown', 'RADIO' | 'CHECKBOX' | 'DROP_DOWN'>> = {
  radio: 'RADIO',
  checkbox: 'CHECKBOX',
  dropdown: 'DROP_DOWN',
};

function buildQuestionPayload(spec: UpdateFormQuestionSpec): {
  readonly fieldName: string;
  readonly body: Record<string, unknown>;
} {
  assertNoForbiddenMediaKeys(spec);
  switch (spec.kind) {
    case 'text':
      return { fieldName: 'textQuestion', body: { textQuestion: { paragraph: false } } };
    case 'paragraph':
      return { fieldName: 'textQuestion', body: { textQuestion: { paragraph: true } } };
    case 'radio':
    case 'checkbox':
    case 'dropdown': {
      if (!Array.isArray(spec.options) || spec.options.length === 0) {
        throw new FormsValidationError(`Choice question (${spec.kind}) requires at least one option`);
      }
      if (spec.options.length > MAX_CHOICE_OPTIONS) {
        throw new FormsValidationError(
          `Choice question (${spec.kind}) exceeds maximum of ${MAX_CHOICE_OPTIONS} options`,
        );
      }
      if (spec.includeOther === true && spec.kind === 'dropdown') {
        throw new FormsValidationError('Dropdown questions do not support an "Other" option');
      }
      const seen = new Set<string>();
      const options: Array<{ readonly value: string } | { readonly isOther: true }> = spec.options.map((raw, idx) => {
        const value = validateSingleLineText(raw, `Option ${idx + 1}`);
        const key = value.trim();
        if (seen.has(key)) {
          throw new FormsValidationError(`Duplicate choice option "${value}"`);
        }
        seen.add(key);
        return { value };
      });
      if (spec.includeOther === true) {
        options.push({ isOther: true });
      }
      return {
        fieldName: 'choiceQuestion',
        body: {
          choiceQuestion: {
            type: CHOICE_TYPE_BY_KIND[spec.kind],
            options,
            ...(spec.shuffle === undefined ? {} : { shuffle: spec.shuffle }),
          },
        },
      };
    }
    case 'scale': {
      if (!Number.isInteger(spec.low) || (spec.low !== 0 && spec.low !== 1)) {
        throw new FormsValidationError('Scale low bound must be 0 or 1');
      }
      if (!Number.isInteger(spec.high) || spec.high < 2 || spec.high > 10) {
        throw new FormsValidationError('Scale high bound must be an integer between 2 and 10');
      }
      const lowLabel = validateOptionalLabel(spec.lowLabel, 'Scale lowLabel');
      const highLabel = validateOptionalLabel(spec.highLabel, 'Scale highLabel');
      return {
        fieldName: 'scaleQuestion',
        body: {
          scaleQuestion: {
            low: spec.low,
            high: spec.high,
            ...(lowLabel === undefined ? {} : { lowLabel }),
            ...(highLabel === undefined ? {} : { highLabel }),
          },
        },
      };
    }
    case 'date':
      return {
        fieldName: 'dateQuestion',
        body: {
          dateQuestion: {
            ...(spec.includeTime === undefined ? {} : { includeTime: spec.includeTime }),
            ...(spec.includeYear === undefined ? {} : { includeYear: spec.includeYear }),
          },
        },
      };
    case 'time':
      return {
        fieldName: 'timeQuestion',
        body: {
          timeQuestion: {
            ...(spec.duration === undefined ? {} : { duration: spec.duration }),
          },
        },
      };
    default: {
      const unreachable: never = spec;
      throw new FormsValidationError(`Unsupported question kind: ${String((unreachable as { kind?: unknown }).kind)}`);
    }
  }
}

export function buildUpdateFormInfoRequest(input: UpdateFormInfoInput): FormsApiRequest {
  const info: Record<string, string> = {};
  const mask: string[] = [];
  if (input.title !== undefined) {
    info.title = validateSingleLineText(input.title, 'Form title');
    mask.push('title');
  }
  if (input.description !== undefined) {
    info.description = validateDescription(input.description, 'Form description');
    mask.push('description');
  }
  if (mask.length === 0) {
    throw new FormsValidationError('updateFormInfo requires at least title or description');
  }
  return {
    updateFormInfo: {
      info,
      updateMask: mask.join(','),
    },
  };
}

export function buildAddQuestionRequest(input: AddFormQuestionInput, index: number): FormsApiRequest {
  validateIndex(index, 'Question index');
  assertNoForbiddenMediaKeys(input);
  const title = validateSingleLineText(input.title, 'Question title');
  const description =
    input.description === undefined ? undefined : validateDescription(input.description, 'Question description');
  const { body } = buildQuestionPayload(input);
  return {
    createItem: {
      item: {
        title,
        ...(description === undefined ? {} : { description }),
        questionItem: {
          question: {
            ...(input.required === undefined ? {} : { required: input.required }),
            ...body,
          },
        },
      },
      location: { index },
    },
  };
}

export function buildAddSectionRequest(input: AddFormSectionInput, index: number): FormsApiRequest {
  validateIndex(index, 'Section index');
  assertNoForbiddenMediaKeys(input);
  const title = validateSingleLineText(input.title, 'Section title');
  const description =
    input.description === undefined ? undefined : validateDescription(input.description, 'Section description');
  return {
    createItem: {
      item: {
        title,
        ...(description === undefined ? {} : { description }),
        pageBreakItem: {},
      },
      location: { index },
    },
  };
}

export function buildUpdateItemRequest(input: UpdateFormItemInput): FormsApiRequest {
  validateIndex(input.index, 'Item index');
  assertNoForbiddenMediaKeys(input);
  const item: Record<string, unknown> = {};
  const mask: string[] = [];

  if (input.itemId !== undefined) {
    item.itemId = validateSingleLineText(input.itemId, 'Item ID', 256);
  }
  if (input.title !== undefined) {
    item.title = validateSingleLineText(input.title, 'Item title');
    mask.push('title');
  }
  if (input.description !== undefined) {
    item.description = validateDescription(input.description, 'Item description');
    mask.push('description');
  }

  if (input.question !== undefined) {
    if (
      input.required !== undefined &&
      input.question.required !== undefined &&
      input.required !== input.question.required
    ) {
      throw new FormsValidationError('Conflicting required values in updateItem');
    }
    const effectiveRequired = input.question.required ?? input.required;
    const { fieldName, body } = buildQuestionPayload(input.question);
    item.questionItem = {
      question: {
        ...(effectiveRequired === undefined ? {} : { required: effectiveRequired }),
        ...body,
      },
    };
    if (effectiveRequired !== undefined) {
      mask.push('questionItem.question.required');
    }
    mask.push(`questionItem.question.${fieldName}`);
  } else if (input.required !== undefined) {
    item.questionItem = {
      question: {
        required: input.required,
      },
    };
    mask.push('questionItem.question.required');
  }

  if (mask.length === 0) {
    throw new FormsValidationError('updateItem requires at least one field to update');
  }

  return {
    updateItem: {
      item,
      location: { index: input.index },
      updateMask: mask.join(','),
    },
  };
}

export function buildMoveItemRequest(originalLocation: number, newLocation: number): FormsApiRequest {
  validateIndex(originalLocation, 'Original item location');
  validateIndex(newLocation, 'Target item location');
  if (originalLocation === newLocation) {
    throw new FormsValidationError('moveItem requires different original and target locations');
  }
  return {
    moveItem: {
      originalLocation: { index: originalLocation },
      newLocation: { index: newLocation },
    },
  };
}

export function buildDeleteItemRequest(index: number): FormsApiRequest {
  validateIndex(index, 'Item index');
  return {
    deleteItem: {
      location: { index },
    },
  };
}

/** Build a `questionId -> title` map from a parsed form to enrich `listResponses` answers. */
export function buildQuestionTitleMap(form: GoogleForm): ReadonlyMap<string, string> {
  const titles = new Map<string, string>();
  for (const item of form.items) {
    if (item.questionId !== undefined && item.questionId !== '' && item.title !== '') {
      titles.set(item.questionId, item.title);
    }
    if (item.rowQuestions !== undefined) {
      for (const row of item.rowQuestions) {
        if (row.questionId === undefined || row.questionId === '') continue;
        const label = item.title !== '' && row.title !== '' ? `${item.title}: ${row.title}` : row.title || item.title;
        if (label !== '') titles.set(row.questionId, label);
      }
    }
  }
  return titles;
}

// ---------------------------------------------------------------------------
// Response parsers
// ---------------------------------------------------------------------------

function unreadable(service: 'Forms' | 'Drive', what: string): GoogleApiError {
  return new GoogleApiError(502, `Google ${service} returned an unreadable ${what}`);
}

function pushNonEmpty(target: string[], value: unknown): void {
  if (typeof value === 'string' && value !== '') target.push(value);
}

function extractUrls(value: string): string[] {
  const matches = value.match(WRITTEN_URL_PATTERN);
  if (matches === null) return [];
  return matches.map((entry) => entry.replace(TRAILING_URL_PUNCTUATION, '')).filter((entry) => entry !== '');
}

function collectAllStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value !== '') out.push(value);
  } else if (Array.isArray(value)) {
    for (const entry of value) collectAllStrings(entry, out);
  } else if (isRecord(value)) {
    for (const entry of Object.values(value)) collectAllStrings(entry, out);
  }
}

function collectImageTexts(image: unknown, texts: string[]): void {
  if (!isRecord(image)) return;
  pushNonEmpty(texts, image.altText);
}

function collectFeedbackTexts(feedback: unknown, texts: string[]): void {
  if (!isRecord(feedback)) return;
  pushNonEmpty(texts, feedback.text);
  if (!Array.isArray(feedback.material)) return;
  for (const entry of feedback.material) {
    if (!isRecord(entry)) continue;
    if (isRecord(entry.link)) pushNonEmpty(texts, entry.link.displayText);
    if (isRecord(entry.video)) pushNonEmpty(texts, entry.video.displayText);
  }
}

function collectGradingTexts(grading: unknown, texts: string[]): void {
  if (!isRecord(grading)) return;
  if (isRecord(grading.correctAnswers) && Array.isArray(grading.correctAnswers.answers)) {
    for (const answer of grading.correctAnswers.answers) {
      if (isRecord(answer)) pushNonEmpty(texts, answer.value);
    }
  }
  collectFeedbackTexts(grading.whenRight, texts);
  collectFeedbackTexts(grading.whenWrong, texts);
  collectFeedbackTexts(grading.generalFeedback, texts);
}

function parseChoiceOptions(
  rawOptions: unknown,
  texts: string[],
): { readonly options: readonly string[]; readonly hasOtherOption: boolean } {
  const options: string[] = [];
  let hasOtherOption = false;
  if (!Array.isArray(rawOptions)) return { options, hasOtherOption };
  for (const entry of rawOptions) {
    if (!isRecord(entry)) continue;
    if (entry.isOther === true) {
      hasOtherOption = true;
      pushNonEmpty(texts, entry.value);
      continue;
    }
    if (typeof entry.value === 'string') {
      options.push(entry.value);
      pushNonEmpty(texts, entry.value);
    }
  }
  return { options, hasOtherOption };
}

function parseFormItem(entry: Record<string, unknown>, texts: string[]): GoogleFormItem {
  const itemId = typeof entry.itemId === 'string' ? entry.itemId : '';
  const title = typeof entry.title === 'string' ? entry.title : '';
  const description = typeof entry.description === 'string' ? entry.description : '';
  pushNonEmpty(texts, title);
  pushNonEmpty(texts, description);

  if (isRecord(entry.questionItem)) {
    collectImageTexts(entry.questionItem.image, texts);
    const question = isRecord(entry.questionItem.question) ? entry.questionItem.question : undefined;
    const questionId = typeof question?.questionId === 'string' ? question.questionId : undefined;
    const required = question?.required === true;
    collectGradingTexts(question?.grading, texts);

    if (isRecord(question?.textQuestion)) {
      const kind: GoogleFormQuestionKind = question.textQuestion.paragraph === true ? 'paragraph' : 'text';
      return {
        itemId,
        ...(questionId === undefined ? {} : { questionId }),
        title,
        description,
        kind,
        required,
      };
    }

    if (isRecord(question?.choiceQuestion)) {
      const cq = question.choiceQuestion;
      const kind: GoogleFormItemKind =
        cq.type === 'RADIO'
          ? 'radio'
          : cq.type === 'CHECKBOX'
            ? 'checkbox'
            : cq.type === 'DROP_DOWN'
              ? 'dropdown'
              : 'unknown';
      const { options, hasOtherOption } = parseChoiceOptions(cq.options, texts);
      return {
        itemId,
        ...(questionId === undefined ? {} : { questionId }),
        title,
        description,
        kind,
        required,
        options,
        ...(typeof cq.shuffle === 'boolean' ? { shuffle: cq.shuffle } : {}),
        ...(hasOtherOption ? { hasOtherOption: true } : {}),
      };
    }

    if (isRecord(question?.scaleQuestion)) {
      const sq = question.scaleQuestion;
      const scaleLow = typeof sq.low === 'number' ? sq.low : undefined;
      const scaleHigh = typeof sq.high === 'number' ? sq.high : undefined;
      const scaleLowLabel = typeof sq.lowLabel === 'string' ? sq.lowLabel : undefined;
      const scaleHighLabel = typeof sq.highLabel === 'string' ? sq.highLabel : undefined;
      pushNonEmpty(texts, scaleLowLabel);
      pushNonEmpty(texts, scaleHighLabel);
      return {
        itemId,
        ...(questionId === undefined ? {} : { questionId }),
        title,
        description,
        kind: 'scale',
        required,
        ...(scaleLow === undefined ? {} : { scaleLow }),
        ...(scaleHigh === undefined ? {} : { scaleHigh }),
        ...(scaleLowLabel === undefined ? {} : { scaleLowLabel }),
        ...(scaleHighLabel === undefined ? {} : { scaleHighLabel }),
      };
    }

    if (isRecord(question?.dateQuestion)) {
      const dq = question.dateQuestion;
      return {
        itemId,
        ...(questionId === undefined ? {} : { questionId }),
        title,
        description,
        kind: 'date',
        required,
        ...(typeof dq.includeTime === 'boolean' ? { includeTime: dq.includeTime } : {}),
        ...(typeof dq.includeYear === 'boolean' ? { includeYear: dq.includeYear } : {}),
      };
    }

    if (isRecord(question?.timeQuestion)) {
      const tq = question.timeQuestion;
      return {
        itemId,
        ...(questionId === undefined ? {} : { questionId }),
        title,
        description,
        kind: 'time',
        required,
        ...(typeof tq.duration === 'boolean' ? { duration: tq.duration } : {}),
      };
    }

    if (isRecord(question?.fileUploadQuestion)) {
      return {
        itemId,
        ...(questionId === undefined ? {} : { questionId }),
        title,
        description,
        kind: 'file_upload',
        required,
      };
    }

    if (isRecord(question?.ratingQuestion)) {
      return {
        itemId,
        ...(questionId === undefined ? {} : { questionId }),
        title,
        description,
        kind: 'rating',
        required,
      };
    }

    return {
      itemId,
      ...(questionId === undefined ? {} : { questionId }),
      title,
      description,
      kind: 'unknown',
      required,
    };
  }

  if (isRecord(entry.questionGroupItem)) {
    const group = entry.questionGroupItem;
    collectImageTexts(group.image, texts);
    const rowQuestions: GoogleFormRowQuestion[] = [];
    if (Array.isArray(group.questions)) {
      for (const rawQuestion of group.questions) {
        if (!isRecord(rawQuestion)) continue;
        const rowTitle =
          isRecord(rawQuestion.rowQuestion) && typeof rawQuestion.rowQuestion.title === 'string'
            ? rawQuestion.rowQuestion.title
            : '';
        pushNonEmpty(texts, rowTitle);
        collectGradingTexts(rawQuestion.grading, texts);
        rowQuestions.push({
          ...(typeof rawQuestion.questionId === 'string' ? { questionId: rawQuestion.questionId } : {}),
          title: rowTitle,
          required: rawQuestion.required === true,
        });
      }
    }
    const gridColumns = isRecord(group.grid) && isRecord(group.grid.columns) ? group.grid.columns : undefined;
    const { options } = parseChoiceOptions(gridColumns?.options, texts);
    return {
      itemId,
      title,
      description,
      kind: 'question_group',
      required: rowQuestions.some((row) => row.required),
      ...(options.length > 0 ? { options } : {}),
      ...(rowQuestions.length > 0 ? { rowQuestions } : {}),
    };
  }

  if (isRecord(entry.pageBreakItem)) {
    return {
      itemId,
      title,
      description,
      kind: 'section',
      required: false,
      sectionHeader: true,
    };
  }

  if (isRecord(entry.textItem)) {
    return {
      itemId,
      title,
      description,
      kind: 'text_block',
      required: false,
    };
  }

  if (isRecord(entry.imageItem)) {
    collectImageTexts(entry.imageItem.image, texts);
    return {
      itemId,
      title,
      description,
      kind: 'image',
      required: false,
    };
  }

  if (isRecord(entry.videoItem)) {
    pushNonEmpty(texts, entry.videoItem.caption);
    return {
      itemId,
      title,
      description,
      kind: 'video',
      required: false,
    };
  }

  return {
    itemId,
    title,
    description,
    kind: 'unknown',
    required: false,
  };
}

function parseForm(payload: unknown): GoogleForm {
  if (!isRecord(payload) || typeof payload.formId !== 'string' || payload.formId === '') {
    throw unreadable('Forms', 'form');
  }
  if (payload.items !== undefined && !Array.isArray(payload.items)) {
    throw unreadable('Forms', 'form items');
  }

  const info = isRecord(payload.info) ? payload.info : undefined;
  const title = typeof info?.title === 'string' ? info.title : '';
  const documentTitle = typeof info?.documentTitle === 'string' ? info.documentTitle : undefined;
  const description = typeof info?.description === 'string' ? info.description : '';
  const responderUri = typeof payload.responderUri === 'string' ? payload.responderUri : undefined;
  const linkedSheetId = typeof payload.linkedSheetId === 'string' ? payload.linkedSheetId : undefined;
  const revisionId = typeof payload.revisionId === 'string' ? payload.revisionId : undefined;

  const publishState =
    isRecord(payload.publishSettings) && isRecord(payload.publishSettings.publishState)
      ? payload.publishSettings.publishState
      : undefined;
  const isPublished = typeof publishState?.isPublished === 'boolean' ? publishState.isPublished : undefined;
  const isAcceptingResponses =
    typeof publishState?.isAcceptingResponses === 'boolean' ? publishState.isAcceptingResponses : undefined;

  const texts: string[] = [];
  pushNonEmpty(texts, title);
  pushNonEmpty(texts, documentTitle);
  pushNonEmpty(texts, description);

  const items: GoogleFormItem[] = [];
  if (Array.isArray(payload.items)) {
    for (const rawItem of payload.items) {
      if (isRecord(rawItem)) {
        items.push(parseFormItem(rawItem, texts));
      }
    }
  }

  // Collect every URL embedded in human text PLUS every string across the raw payload
  // not already in `texts`, excluding Google's own top-level `responderUri` metadata
  // field so callers running outbound link checks on an unpublished/restricted form
  // never self-block on the form's own responder link. Any URL written inside `info`
  // or `items` remains in `texts` and `references`.
  const textSet = new Set(texts);
  const referenceSet = new Set<string>();
  for (const text of texts) {
    for (const url of extractUrls(text)) {
      referenceSet.add(url);
    }
  }
  const allPayloadStrings: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'responderUri') continue;
    collectAllStrings(value, allPayloadStrings);
  }
  for (const value of allPayloadStrings) {
    if (!textSet.has(value)) {
      referenceSet.add(value);
    }
    for (const url of extractUrls(value)) {
      referenceSet.add(url);
    }
  }

  return {
    id: payload.formId,
    title,
    ...(documentTitle === undefined ? {} : { documentTitle }),
    description,
    ...(responderUri === undefined ? {} : { responderUri }),
    ...(linkedSheetId === undefined ? {} : { linkedSheetId }),
    ...(isPublished === undefined ? {} : { isPublished }),
    ...(isAcceptingResponses === undefined ? {} : { isAcceptingResponses }),
    ...(revisionId === undefined ? {} : { revisionId }),
    items,
    texts,
    references: [...referenceSet],
  };
}

function lookupQuestionTitle(
  questionTitles: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
  questionId: string,
): string | undefined {
  if (questionTitles === undefined) return undefined;
  if (questionTitles instanceof Map) return questionTitles.get(questionId);
  const value = (questionTitles as Readonly<Record<string, string | undefined>>)[questionId];
  return typeof value === 'string' ? value : undefined;
}

function parseAnswer(
  key: string,
  raw: unknown,
  questionTitles: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
): GoogleFormAnswer | undefined {
  if (!isRecord(raw)) return undefined;
  const questionId = typeof raw.questionId === 'string' && raw.questionId !== '' ? raw.questionId : key;
  const values: string[] = [];

  if (isRecord(raw.textAnswers) && Array.isArray(raw.textAnswers.answers)) {
    for (const entry of raw.textAnswers.answers) {
      if (isRecord(entry) && typeof entry.value === 'string') {
        values.push(entry.value);
      }
    }
  }

  if (isRecord(raw.fileUploadAnswers) && Array.isArray(raw.fileUploadAnswers.answers)) {
    for (const entry of raw.fileUploadAnswers.answers) {
      if (!isRecord(entry)) continue;
      const fileName = typeof entry.fileName === 'string' && entry.fileName !== '' ? entry.fileName : undefined;
      const fileId = typeof entry.fileId === 'string' && entry.fileId !== '' ? entry.fileId : undefined;
      if (fileName !== undefined && fileId !== undefined) {
        values.push(`${fileName} (${fileId})`);
      } else if (fileName !== undefined) {
        values.push(fileName);
      } else if (fileId !== undefined) {
        values.push(fileId);
      }
    }
  }

  const questionTitle = lookupQuestionTitle(questionTitles, questionId);
  return {
    questionId,
    ...(questionTitle === undefined ? {} : { questionTitle }),
    values,
  };
}

function parseFormResponse(
  raw: unknown,
  questionTitles: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
): GoogleFormResponse {
  if (!isRecord(raw) || typeof raw.responseId !== 'string' || raw.responseId === '') {
    throw unreadable('Forms', 'form response');
  }
  const answers: GoogleFormAnswer[] = [];
  if (isRecord(raw.answers)) {
    for (const [key, entry] of Object.entries(raw.answers)) {
      const parsed = parseAnswer(key, entry, questionTitles);
      if (parsed !== undefined) answers.push(parsed);
    }
  }
  return {
    responseId: raw.responseId,
    ...(typeof raw.createTime === 'string' ? { createTime: raw.createTime } : {}),
    ...(typeof raw.lastSubmittedTime === 'string' ? { lastSubmittedTime: raw.lastSubmittedTime } : {}),
    ...(typeof raw.respondentEmail === 'string' ? { respondentEmail: raw.respondentEmail } : {}),
    answers,
  };
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

const FORMS_BASE = 'https://forms.googleapis.com/v1/forms';
const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';

export function createFormsApi(options: FormsClientOptions): FormsApi {
  const driveOptions: GoogleClientOptions = {
    ...options,
    token: options.driveToken ?? options.token,
  };
  const formUrl = (formId: string) => `${FORMS_BASE}/${encodeURIComponent(formId)}`;

  async function runBatchUpdate(
    formId: string,
    requests: readonly FormsApiRequest[],
    batchOptions?: FormsBatchUpdateOptions,
  ): Promise<FormsBatchUpdateResult> {
    validateGoogleId(formId, 'Form ID');
    if (requests.length === 0) {
      throw new FormsValidationError('batchUpdate requires at least one request');
    }
    if (requests.length > MAX_BATCH_REQUESTS) {
      throw new FormsValidationError(`batchUpdate exceeds maximum of ${MAX_BATCH_REQUESTS} requests`);
    }
    if (batchOptions?.requiredRevisionId !== undefined) {
      validateSingleLineText(batchOptions.requiredRevisionId, 'requiredRevisionId', 256);
    }

    const payload = await googleJson(options, `${formUrl(formId)}:batchUpdate`, {
      method: 'POST',
      body: {
        ...(batchOptions?.includeFormInResponse === undefined
          ? {}
          : { includeFormInResponse: batchOptions.includeFormInResponse }),
        ...(batchOptions?.requiredRevisionId === undefined
          ? {}
          : { writeControl: { requiredRevisionId: batchOptions.requiredRevisionId } }),
        requests,
      },
    });
    if (!isRecord(payload)) throw unreadable('Forms', 'batch update response');

    const replies = Array.isArray(payload.replies) ? payload.replies.filter(isRecord) : [];
    const form = isRecord(payload.form) ? parseForm(payload.form) : undefined;
    const writeControlRevisionId =
      isRecord(payload.writeControl) && typeof payload.writeControl.requiredRevisionId === 'string'
        ? payload.writeControl.requiredRevisionId
        : isRecord(payload.writeControl) && typeof payload.writeControl.targetRevisionId === 'string'
          ? payload.writeControl.targetRevisionId
          : undefined;
    const revisionId = writeControlRevisionId ?? form?.revisionId;

    return {
      ...(revisionId === undefined ? {} : { revisionId }),
      replies,
      ...(form === undefined ? {} : { form }),
    };
  }

  async function createUnpublished(input: CreateUnpublishedFormInput): Promise<CreatedUnpublishedForm> {
    const title = validateSingleLineText(input.title, 'Form title');
    const documentTitle =
      input.documentTitle === undefined ? title : validateSingleLineText(input.documentTitle, 'Document title');

    // Forms API v1 create ONLY accepts info.title and info.documentTitle.
    // Explicitly pass unpublished=true so newly created forms never inherit domain auto-publish defaults,
    // and always set documentTitle so the Drive file name is never left untitled.
    const created = await googleJson(options, `${FORMS_BASE}?unpublished=true`, {
      method: 'POST',
      body: {
        info: {
          title,
          documentTitle,
        },
      },
    });
    if (!isRecord(created) || typeof created.formId !== 'string' || created.formId === '') {
      throw unreadable('Forms', 'created form');
    }
    const revisionId = typeof created.revisionId === 'string' ? created.revisionId : undefined;
    return {
      formId: created.formId,
      ...(revisionId === undefined ? {} : { revisionId }),
    };
  }

  async function moveToFolder(formId: string, input: MoveFormToFolderInput): Promise<void> {
    validateGoogleId(formId, 'Form ID');
    const folder = validateGoogleId(input.folder, 'Target folder ID');
    const requestKey = validateRequestKey(input.requestKey);

    // Read existing Drive parents so the form moves cleanly out of My Drive root without duplicate parents.
    const metaParams = new URLSearchParams({ fields: 'parents', supportsAllDrives: 'true' });
    const driveMeta = await googleJson(
      driveOptions,
      `${DRIVE_FILES}/${encodeURIComponent(formId)}?${metaParams.toString()}`,
    );
    if (!isRecord(driveMeta)) throw unreadable('Drive', 'file parents');
    const existingParents = Array.isArray(driveMeta.parents)
      ? driveMeta.parents.filter((parent): parent is string => typeof parent === 'string' && parent !== '')
      : [];
    const removeParents = existingParents.filter((parent) => parent !== folder);
    const needsAddParent = !existingParents.includes(folder);

    // Move into the target folder, lock writersCanShare, and stamp the recovery requestKey in Drive appProperties.
    const patchParams = new URLSearchParams({
      supportsAllDrives: 'true',
      fields: 'id,parents',
    });
    if (needsAddParent) patchParams.set('addParents', folder);
    if (removeParents.length > 0) patchParams.set('removeParents', removeParents.join(','));
    const patched = await googleJson(
      driveOptions,
      `${DRIVE_FILES}/${encodeURIComponent(formId)}?${patchParams.toString()}`,
      {
        method: 'PATCH',
        body: {
          appProperties: { [FORM_REQUEST_KEY_PROPERTY]: requestKey },
          writersCanShare: false,
        },
      },
    );
    if (!isRecord(patched) || typeof patched.id !== 'string') {
      throw unreadable('Drive', 'updated form metadata');
    }
    if (!Array.isArray(patched.parents) || patched.parents.length !== 1 || patched.parents[0] !== folder) {
      throw new GoogleApiError(502, 'Google Drive did not confirm moving the form into the job folder');
    }
  }

  async function setDescription(
    formId: string,
    description: string,
    descOptions?: { readonly requiredRevisionId?: string },
  ): Promise<void> {
    validateGoogleId(formId, 'Form ID');
    const validated = validateDescription(description, 'Form description');
    await runBatchUpdate(
      formId,
      [buildUpdateFormInfoRequest({ description: validated })],
      descOptions?.requiredRevisionId === undefined
        ? undefined
        : { requiredRevisionId: descOptions.requiredRevisionId },
    );
  }

  return {
    createUnpublished,
    moveToFolder,
    setDescription,

    async create(input) {
      const title = validateSingleLineText(input.title, 'Form title');
      const documentTitle =
        input.documentTitle === undefined ? undefined : validateSingleLineText(input.documentTitle, 'Document title');
      const description =
        input.description === undefined ? undefined : validateDescription(input.description, 'Form description');
      const folder = validateGoogleId(input.folder, 'Target folder ID');
      const requestKey = validateRequestKey(input.requestKey);

      const { formId, revisionId } = await createUnpublished({
        title,
        ...(documentTitle === undefined ? {} : { documentTitle }),
      });
      await moveToFolder(formId, { folder, requestKey });
      if (description !== undefined && description !== '') {
        await setDescription(
          formId,
          description,
          revisionId === undefined ? undefined : { requiredRevisionId: revisionId },
        );
      }
      return formId;
    },

    async findCreated(requestKey) {
      validateRequestKey(requestKey);
      const query = new URLSearchParams({
        q: `'me' in owners and mimeType = '${FORM_MIME_TYPE}' and appProperties has { key='${FORM_REQUEST_KEY_PROPERTY}' and value='${requestKey}' }`,
        fields: 'files(id),nextPageToken,incompleteSearch',
        pageSize: '2',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      const payload = await googleJson(driveOptions, `${DRIVE_FILES}?${query.toString()}`);
      if (!isRecord(payload) || !Array.isArray(payload.files)) {
        throw unreadable('Drive', 'form search');
      }
      if (payload.incompleteSearch === true || payload.nextPageToken !== undefined || payload.files.length > 1) {
        throw new Error('Google could not uniquely confirm the earlier form creation');
      }
      const file: unknown = payload.files[0];
      if (file === undefined) return undefined;
      if (!isRecord(file) || typeof file.id !== 'string' || file.id === '') {
        throw unreadable('Drive', 'form ID');
      }
      return file.id;
    },

    async read(formId) {
      validateGoogleId(formId, 'Form ID');
      const payload = await googleJson(options, formUrl(formId));
      return parseForm(payload);
    },

    batchUpdate: runBatchUpdate,

    async setPublishSettings(formId, input) {
      validateGoogleId(formId, 'Form ID');
      if (!input.isPublished && input.isAcceptingResponses) {
        throw new FormsValidationError('An unpublished form cannot accept responses');
      }
      await googleJson(options, `${formUrl(formId)}:setPublishSettings`, {
        method: 'POST',
        body: {
          publishSettings: {
            publishState: {
              isPublished: input.isPublished,
              isAcceptingResponses: input.isAcceptingResponses,
            },
          },
          updateMask: 'publishState',
        },
      });
    },

    async listResponses(formId, listOptions) {
      validateGoogleId(formId, 'Form ID');
      const maxPages =
        listOptions?.maxPages === undefined
          ? DEFAULT_LIST_RESPONSES_MAX_PAGES
          : validatePositiveInt(listOptions.maxPages, 'maxPages');
      const maxResponses =
        listOptions?.maxResponses === undefined
          ? DEFAULT_LIST_RESPONSES_MAX_RESPONSES
          : validatePositiveInt(listOptions.maxResponses, 'maxResponses');
      const requestedPageSize =
        listOptions?.pageSize === undefined
          ? undefined
          : validatePositiveInt(listOptions.pageSize, 'pageSize', MAX_RESPONSES_PAGE_SIZE);
      const filter =
        listOptions?.filter === undefined ? undefined : validateSingleLineText(listOptions.filter, 'filter', 1_024);
      let currentPageToken =
        listOptions?.pageToken === undefined
          ? undefined
          : validateSingleLineText(listOptions.pageToken, 'pageToken', 4_096);

      const responses: GoogleFormResponse[] = [];
      let nextPageToken: string | undefined;
      let truncated = false;

      for (let page = 0; page < maxPages; page += 1) {
        const remaining = maxResponses - responses.length;
        if (remaining <= 0) break;

        const effectivePageSize = requestedPageSize === undefined ? remaining : Math.min(requestedPageSize, remaining);
        const params = new URLSearchParams({
          pageSize: String(Math.min(effectivePageSize, MAX_RESPONSES_PAGE_SIZE)),
        });
        if (currentPageToken !== undefined) params.set('pageToken', currentPageToken);
        if (filter !== undefined) params.set('filter', filter);

        const payload = await googleJson(options, `${formUrl(formId)}/responses?${params.toString()}`);
        if (!isRecord(payload)) throw unreadable('Forms', 'responses list');
        if (payload.responses !== undefined && !Array.isArray(payload.responses)) {
          throw unreadable('Forms', 'responses list');
        }

        const pageEntries = Array.isArray(payload.responses) ? payload.responses : [];
        const rawNextToken =
          typeof payload.nextPageToken === 'string' && payload.nextPageToken !== '' ? payload.nextPageToken : undefined;
        if (rawNextToken !== undefined && rawNextToken === currentPageToken) {
          throw unreadable('Forms', 'paginated responses list');
        }

        if (pageEntries.length > remaining) {
          for (const rawEntry of pageEntries.slice(0, remaining)) {
            responses.push(parseFormResponse(rawEntry, listOptions?.questionTitles));
          }
          // Mid-page slice: do not expose Google's nextPageToken because it would skip the unsliced tail.
          truncated = true;
          nextPageToken = undefined;
          break;
        }

        for (const rawEntry of pageEntries) {
          responses.push(parseFormResponse(rawEntry, listOptions?.questionTitles));
        }

        if (rawNextToken === undefined) {
          nextPageToken = undefined;
          truncated = false;
          break;
        }

        if (responses.length >= maxResponses || page === maxPages - 1) {
          nextPageToken = rawNextToken;
          truncated = true;
          break;
        }

        currentPageToken = rawNextToken;
      }

      return {
        responses,
        ...(nextPageToken === undefined ? {} : { nextPageToken }),
        totalReturned: responses.length,
        truncated,
      };
    },
  };
}
