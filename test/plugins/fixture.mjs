export function activate(api) {
  api.context.push('up')
  return { dispose() { api.context.push('down') } }
}
