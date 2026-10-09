'use strict'

function validateChatMessages(messages) {
  function invalid(message) {
    const error = new Error(message)
    error.statusCode = 400
    throw error
  }
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 13) invalid('Conversation invalide (13 messages maximum).')
  let total = 0
  const clean = messages.map(item => {
    if (!item || !['user', 'assistant'].includes(item.role) || typeof item.content !== 'string' ||
        !item.content.trim() || item.content.length > 4000) invalid('Message invalide (4000 caracteres maximum).')
    total += item.content.length
    return { role: item.role, content: item.content.trim() }
  })
  if (total > 16000 || clean.at(-1).role !== 'user') invalid('Conversation trop longue ou dernier message invalide.')
  return clean
}

module.exports = { validateChatMessages }
