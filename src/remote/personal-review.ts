import { needsConfirmation } from '../memory/formation/evidence.js';
import type { PersonalMutation } from './personal-contract.js';

type ReviewFields = Pick<Extract<PersonalMutation, { action: 'add' }>,
  'title' | 'content' | 'facts' | 'tags' | 'applicability'>;

export function personalNeedsReview(value: ReviewFields): boolean {
  const body = [value.content, ...value.facts, ...value.tags, value.applicability ?? ''].join(' ');
  return needsConfirmation(value.title, body) || /待确认/u.test(value.title + ' ' + body);
}
