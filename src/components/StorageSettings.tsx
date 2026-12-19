import { useT } from '../i18n';
import { t as translate, formatNumber } from '../i18n/core';
import { useEffect, useState } from 'react';
import { clearPreviewCache, PREVIEW_BUDGET, previewCacheBytes } from '../media/files';
import { clearProxies, PROXY_BUDGET, proxyStorageBytes } from '../media/proxy';
import { reportError } from '../toast/store';

export function StorageSettings() {
  useT();
  const [bytes, setBytes] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [proxyBytes, setProxyBytes] = useState<number | null>(null);
  useEffect(() => { void proxyStorageBytes().then(setProxyBytes, e => reportError(translate('couldNotReadTheProxies'), e)); }, []);
  useEffect(() => { void previewCacheBytes().then(setBytes, e => reportError(translate('couldNotReadThePreviewCache'), e)); }, []);
  return <div className="storage-dialog">
      <div><h3>{translate('projectHomePreviewCache')}</h3><p>{translate('projectHomePreviewCacheHint')}</p></div>
      <div className="storage-meter-label"><span>{bytes === null ? translate('storageCheckingUsage') : translate('storageMiBUsed', { value1: formatNumber(bytes / 1048576, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })}</span><span>{PREVIEW_BUDGET / 1048576}{' '}{translate('projectHomeMiBLimit')}</span></div>
      <meter min={0} max={PREVIEW_BUDGET} value={bytes ?? 0} aria-label={translate('projectHomePreviewCacheUsage')} />
      <button className="gb" disabled={busy || bytes === null || bytes === 0} onClick={() => {
        setBusy(true);
        void clearPreviewCache().then(async () => { setBytes(await previewCacheBytes()); setMessage(translate('storageCacheCleared')); window.dispatchEvent(new Event('media-preview-change')); }).catch(e => reportError(translate('couldNotClearThePreviewCache'), e)).finally(() => setBusy(false));
      }}>{busy ? translate('storageClearing') : translate('storageClearPreviewCache')}</button>
      <div><h3>{translate('storageProxies')}</h3><p>{translate('storageProxiesHint')}</p></div>
      <div className="storage-meter-label"><span>{proxyBytes === null ? translate('storageCheckingUsage') : translate('storageMiBUsed', { value1: formatNumber(proxyBytes / 1048576, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })}</span><span>{PROXY_BUDGET / 1048576}{' '}{translate('projectHomeMiBLimit')}</span></div>
      <meter min={0} max={PROXY_BUDGET} value={proxyBytes ?? 0} aria-label={translate('storageProxies')} />
      <button className="gb" disabled={busy || !proxyBytes} onClick={() => {
        setBusy(true);
        void clearProxies().then(async () => { setProxyBytes(await proxyStorageBytes()); setMessage(translate('storageProxiesCleared')); }).catch(e => reportError(translate('couldNotClearTheProxies'), e)).finally(() => setBusy(false));
      }}>{busy ? translate('storageClearing') : translate('storageClearProxies')}</button>
      <p className="storage-note">{translate('projectHomeProjectEditsAndMediaLinksAreSavedInThisBrowserKeepADownloadedProjectOrAPackageAsABackup')}</p>
      <p role="status">{message}</p>
    </div>;
}
