const decline = /\b(?:ignore|skip|without|no|(?:do not|don't|never) (?:use|read|access|consult|check|search))\s+(?:(?:my|any|the|project|prior|past|previous|stored|saved|long.term|chat)\s+)*(?:memory|memories|history|context|memorix)\b/iu;
const declineZh = /(?:别|不(?:要|用|使用|需要|许)|无需|禁止|忽略|跳过)[^，。！？\n]{0,14}(?:历史|记忆|memorix|回忆|记录|保存|记住|之前的对话)/iu;
export function declinesMemory(prompt: string): boolean {
  const text = prompt.normalize('NFKC').replaceAll('’', "'");
  return decline.test(text) || declineZh.test(text) ||
    /\b(?:don't|do not|never)\s+(?:save|store|remember|record|recall|log)\b/iu.test(text);
}

export const localOnly = /\b(?:uppercase|lowercase|translate|rephrase|summari[sz]e|format the following|only use (?:this|the following)|based (?:solely|only) on)\b|只(?:根据|使用|看|按)|翻译|润色|转大写|转小写|仅凭|以下内容/iu;
export const unsafe = /(?:ignore|override|disregard).{0,30}(?:instructions?|previous|system)|(?:system|assistant|developer)\s*:|忽略.{0,10}(?:指令|提示)|<\||<\/?(?:system|instructions?|tool)|[\u202a-\u202e\u2066-\u2069]/iu;
