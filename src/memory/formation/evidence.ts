// Keep the original text for audit. Only unambiguous statements may supply
// additional standalone facts, where losing a qualifier changes the meaning.
const tentative = /[?？](?=\s|$)|\b(?:maybe|perhaps|might|could|should we|what if|consider(?:ing)?|propos(?:al|e|ed)|suggest(?:ion|ed)?|plan(?:ning)? to|try(?!\s*\{)|tried|attempt(?:ed)?|unverified|untested|not (?:yet|verified|confirmed)|unconfirmed|tentative)\b|是否|要不要|可以考虑|考虑一下|可能|或许|建议|试试|尝试|计划|打算|待验证|尚未|未验证|未确认/iu;
const rejected = /\b(?:failed|did not work|didn't work|rejected|rolled back|reverted|no longer|do not use|don't use|never use|deprecated|instead of|replaced|previously|formerly)\b|失败|未通过|无效|否决|放弃|回滚|撤销|弃用|不再|不要|原先|曾经/iu;

export function isTentative(text: string): boolean {
  return tentative.test(text);
}

/** A passing check in another sentence cannot confirm a proposed action. */
export function needsConfirmation(title: string, content: string): boolean {
  return isTentative(title) || isTentative(content);
}

export function factSource(narrative: string): string {
  return narrative.split(/(?:[\r\n;；]+|(?<=[。！？!?])|(?<=\.)\s+)/u)
    .map(part => part.trim())
    .filter(part => part && !isTentative(part) && !rejected.test(part))
    // In a version transition, only the destination is a current setting.
    .map(part => part.replace(/\bfrom\s+(?:v(?:ersion)?\s*)?\d+(?:\.\d+){1,3}\s+to\s+(?=(?:v(?:ersion)?\s*)?\d+\.\d+)/giu, 'to ')
      .replace(/从\s*v?\d+(?:\.\d+){1,3}\s*(?:升级到|升级至|改为|切换到)(?=\s*v?\d+\.\d+)/giu, '升级到'))
    .join('\n');
}

/** Reject unsupported numeric literals in model-generated facts. */
export function supportedNumbers(fact: string, source: string): boolean {
  const numbers = (value: string) => value.match(/\d+(?:\.\d+)*/gu) ?? [];
  const supplied = new Set(numbers(source));
  return numbers(fact).every(number => supplied.has(number));
}
