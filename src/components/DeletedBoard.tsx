// What a window shows for a board that has been deleted elsewhere.
type Actions = {
  /** A save as a new board is under way. */
  saving: boolean;
  onSaveAsNew: () => void;
  onBack: () => void;
};

function DeletedActions({ saving, onSaveAsNew, onBack }: Actions) {
  return (
    <div className="deleted-actions">
      <button type="button" className="btn btn-primary" disabled={saving} onClick={onSaveAsNew}>
        另存为新画板
      </button>
      <button type="button" className="btn btn-secondary" onClick={onBack}>
        返回列表
      </button>
    </div>
  );
}

/** Above the editor of a board that was deleted while open. */
export function DeletedBanner(actions: Actions) {
  return (
    <div className="error-banner deleted-banner" role="alert">
      <span>画板已在别处被删除，现在只能查看。可以把当前内容另存为新画板。</span>
      <DeletedActions {...actions} />
    </div>
  );
}

/** In place of the editor, for a deleted board that has a backup on this device. */
export function DeletedScreen(actions: Actions) {
  return (
    <div className="workspace-placeholder deleted-screen">
      <div>
        画板已被删除。
        <br />
        这台设备上还留着一份没保存的内容。
      </div>
      <DeletedActions {...actions} />
    </div>
  );
}
