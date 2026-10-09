export function prepareChatTurn(messages, question, editingIndex = null) {
  const history = editingIndex === null ? messages : messages.slice(0, editingIndex)
  const context = []
  let size = question.length
  for (const message of history.slice(-12).reverse()) {
    if (size + message.content.length > 14000 || message.content.length > 4000) break
    context.unshift({ role: message.role, content: message.content })
    size += message.content.length
  }
  const user = { role: 'user', content: question }
  return { history: [...history, user], requestMessages: [...context, user] }
}
