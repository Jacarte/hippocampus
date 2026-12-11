/** The `run` URL parameter: the pi session id to filter the Library by. Blank or missing means no filter. */
export function sessionFilterFromParam(value: string | null): string {
  return value?.trim() ?? ''
}
