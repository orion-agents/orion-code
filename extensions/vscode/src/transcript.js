class Transcript {
  entries = [];
  tools = new Map();

  add(kind, text) {
    this.entries.push({ kind, text });
  }

  update(update) {
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
      case 'agent_message_chunk': {
        if (update.content.type !== 'text' || !update.content.text) return;
        const kind = update.sessionUpdate === 'user_message_chunk' ? 'user' : 'agent';
        const previous = this.entries.at(-1);
        if (previous?.kind === kind) previous.text += update.content.text;
        else this.add(kind, update.content.text);
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        let tool = this.tools.get(update.toolCallId);
        if (!tool) {
          tool = { kind: 'tool', title: 'Tool', status: 'pending', text: '' };
          this.tools.set(update.toolCallId, tool);
          this.entries.push(tool);
        }
        if (update.title !== undefined) tool.title = update.title;
        if (update.status !== undefined) tool.status = update.status;
        if (update.content !== undefined) {
          tool.text = update.content
            .filter(item => item.type === 'content' && item.content.type === 'text')
            .map(item => item.content.text)
            .join('\n');
        }
        break;
      }
    }
  }
}

module.exports = { Transcript };
