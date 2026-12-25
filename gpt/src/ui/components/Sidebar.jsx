import React, { useEffect, useRef, useState } from 'react';
import { followLink } from '../../../../src/ui/navigation.mjs';

export function Sidebar({
  open,
  conversations,
  activeConversationId,
  searchQuery,
  onSearchChange,
  chatUrl,
  setupUrl,
  onNewChat,
  onRenameConversation,
  onDeleteConversation,
  onCloseMobile,
}) {
  const [renamingId, setRenamingId] = useState(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const renameInputRef = useRef(null);

  useEffect(() => {
    if (renamingId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingId]);

  function startRename(item) {
    setConfirmDeleteId(null);
    setRenamingId(item.id);
    setRenameDraft(item.title || '');
  }

  async function commitRename(item) {
    const clean = String(renameDraft || '').trim();
    setRenamingId(null);
    if (!clean || clean === item.title) return;
    await onRenameConversation(item, clean);
  }

  async function commitDelete(item) {
    setConfirmDeleteId(null);
    await onDeleteConversation(item);
  }

  return <>
    <aside className={`gpt-sidebar ${open ? 'open' : ''}`}>
      <div className="gpt-sidebar-head">
        <button type="button" className="gpt-new-chat" onClick={onNewChat} title="New chat (Ctrl+Shift+O)">
          <span>＋ New chat</span>
          <kbd className="gpt-kbd">Alt+N</kbd>
        </button>
        <div className="gpt-sidebar-search">
          <input
            type="search"
            aria-label="Search conversations"
            placeholder="Search chats…"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
          />
          {searchQuery ? <button type="button" className="gpt-search-clear" aria-label="Clear search" onClick={() => onSearchChange('')}>×</button> : null}
        </div>
      </div>

      <div className="gpt-conversation-list">
        {!conversations.length && searchQuery ? <div className="gpt-sidebar-empty">No matching chats</div> : null}
        {conversations.map((item) => {
          const isActive = activeConversationId === item.id;
          const isRenaming = renamingId === item.id;
          const isConfirmingDelete = confirmDeleteId === item.id;
          return <div key={item.id} className={`gpt-conversation ${isActive ? 'active' : ''}`}>
            {isRenaming ? <form className="gpt-rename-form" onSubmit={(event) => { event.preventDefault(); void commitRename(item); }}>
              <input
                ref={renameInputRef}
                value={renameDraft}
                aria-label="Conversation title"
                onChange={(event) => setRenameDraft(event.target.value)}
                onBlur={() => void commitRename(item)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') { event.preventDefault(); setRenamingId(null); }
                }}
              />
            </form> : isConfirmingDelete ? <div className="gpt-delete-confirm">
              <span>Delete chat?</span>
              <div>
                <button type="button" className="danger" onClick={() => void commitDelete(item)}>Delete</button>
                <button type="button" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
              </div>
            </div> : <>
              <a
                href={chatUrl(item.id)}
                className="gpt-conversation-open"
                onClick={(event) => { followLink(event, chatUrl(item.id)); onCloseMobile(); }}
              >
                <span>{item.title}</span>
                <small>{item.messageCount || 0} messages</small>
              </a>
              <div className="gpt-conversation-actions">
                <button type="button" aria-label={`Rename ${item.title}`} title="Rename conversation" onClick={() => startRename(item)}>✎</button>
                <button type="button" aria-label={`Delete ${item.title}`} title="Delete conversation" onClick={() => { setRenamingId(null); setConfirmDeleteId(item.id); }}>×</button>
              </div>
            </>}
          </div>;
        })}
      </div>

      <a href={setupUrl} className="gpt-settings-link" onClick={(event) => followLink(event, setupUrl)}>⚙ Setup &amp; models</a>
    </aside>
    {open ? <button type="button" className="gpt-mobile-scrim" aria-label="Close chats" onClick={onCloseMobile} /> : null}
  </>;
}
