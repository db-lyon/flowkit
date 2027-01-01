export function activate(api) {
  api.onDispose(() => api.context.push('undo'))
  api.require('models.register')
}
