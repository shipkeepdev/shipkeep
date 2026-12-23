/** What a text field holds, from its own event. */
export function inputText(event: Event): string {
  const field = event.target;
  return field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
    ? field.value
    : '';
}
