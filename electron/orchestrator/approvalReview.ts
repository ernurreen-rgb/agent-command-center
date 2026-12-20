/** Text-only native dialogs: no renderer, URL, clipboard, or temporary file. */
export function approvalPage(summary: string, page: number, standalone: boolean, who: string) {
  const width = 700;
  // Native string dialogs should not split a Unicode code point or hide control characters.
  const chars = Array.from(summary.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,
    ch => 'U+' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')));
  const pages = Math.max(1, Math.ceil(chars.length / width));
  const pos = Math.min(Math.max(0,page), pages-1);
  const buttons = ['Отклонить','Разрешить'];
  if (pos+1 < pages) buttons.push('Далее');
  if (pos > 0) buttons.push('Назад');
  return {
    message: standalone ? who + ' хочет передать задание облачному OpenAI Dots (без локального запуска).'
      : 'Разрешить действие по запросу ' + who + '?',
    detail: (pages > 1 ? 'Показана часть ' + (pos+1) + ' из ' + pages + '. Весь текст доступен по страницам.\n\n' : '')
      + chars.slice(pos*width,(pos+1)*width).join('') + '\n\nБез ответа за 10 минут запрос будет отклонён.',
    buttons,
  };
}
