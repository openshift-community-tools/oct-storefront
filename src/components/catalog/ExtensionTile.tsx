import React, { FC } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom-v5-compat';
import { Label, LabelGroup, Button } from '@patternfly/react-core';
import {
  CatalogItem,
  downloadCount,
  ratingAverage,
  openshiftMinors,
  UpstreamProject,
} from '../../utils/catalog-types';
import { isHttpsUrl } from '../../utils/parse-tools';
import { reportIssueUrl } from '../../utils/issue-link';
import { resolveTileIcon } from '../../utils/tile-icons';
import { LEVEL_COLOR } from './InstallReviewModal';
import './catalog.css';

const Star: FC<{ filled: boolean; onClick?: () => void; disabled?: boolean }> = ({
  filled,
  onClick,
  disabled,
}) => (
  <button
    type="button"
    className={`ct-star${filled ? ' ct-star--on' : ''}`}
    onClick={onClick}
    disabled={disabled}
    aria-hidden={!onClick}
  >
    ★
  </button>
);

/** "Report an issue": opens the tool's tracker (a prefilled GitHub new-issue page) in a new tab. */
export const ReportIssueLink: FC<{ href: string }> = ({ href }) => {
  const { t } = useTranslation('plugin__oct-storefront');
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {t('Report an issue')}
    </a>
  );
};

/**
 * A packaged upstream project's author (spec.upstream), with the "Report an issue" link:
 * `issuesHref` when given (the prefilled new-issue page), else `upstream.issues`. Links open
 * in a new tab, and only https URLs (the parser already drops anything else).
 */
export const UpstreamCredit: FC<{ upstream: UpstreamProject; issuesHref?: string }> = ({ upstream, issuesHref }) => {
  const { t } = useTranslation('plugin__oct-storefront');
  const href = issuesHref || upstream.issues;
  return (
    <p className="ct-tile__meta">
      <span title={upstream.git}>{t('by {{author}}', { author: upstream.author })}</span>
      {isHttpsUrl(href) ? (
        <>
          {' · '}
          <ReportIssueLink href={href} />
        </>
      ) : null}
    </p>
  );
};

export const ExtensionTile: FC<{
  item: CatalogItem;
  preferPublic: boolean;
  busy: boolean;
  /** The synced catalog isn't loaded yet: version lines are hidden and version actions wait. */
  loading?: boolean;
  onAdd: () => void;
  onEnable: () => void;
  onUpdate: () => void;
  onChangeVersion: () => void;
  onRemove: () => void;
  onRemoveFromCatalog?: () => void;
  onRate: (stars: number) => void;
  /** The cluster's OpenShift version, for the "Report an issue" text. */
  openshift?: string;
}> = ({ item, preferPublic, busy, loading = false, onAdd, onEnable, onUpdate, onRemove, onRemoveFromCatalog, onChangeVersion, onRate, openshift }) => {
  const { t } = useTranslation('plugin__oct-storefront');
  const navigate = useNavigate();
  const { tool, stats, enabled, installed } = item;
  const avg = ratingAverage(stats, preferPublic);
  const downloads = downloadCount(stats, preferPublic);
  // Your own vote when you've rated, else the (rounded) average.
  const mine = stats.clusterRating || 0;
  const shown = mine || Math.round(avg);
  const versions = openshiftMinors(tool.spec).join(', ') || t('Unknown');
  const badge = tool.spec.source === 'external' ? t('External') : t('Community');
  const updateVer = item.updateAvailable?.version;
  const canPickVersion = (item.compatibleSemvers || []).length > 1;
  const icon = resolveTileIcon(tool);
  // Every tool with a GitHub repository (or an upstream tracker) gets "Report an issue".
  const issueHref = reportIssueUrl(tool, {
    installedVersion: item.installedVersion,
    latestVersion: item.addVersion?.version,
    openshift,
  });
  const credit = tool.spec.source === 'community' && tool.spec.upstream;
  // Add, Update and the pickers read versions from the catalog: until the synced one is
  // in they would offer the bundled catalog's, so they wait (aria-disabled keeps the title).
  const waiting = loading ? { isAriaDisabled: true, title: t('Loading catalog…') } : {};

  return (
    <article className="ct-tile" id={`ct-tile-${item.id}`}>
      <header className="ct-tile__header">
        <div className="ct-tile__heading">
          {icon ? (
            <img
              className="ct-tile__icon"
              src={icon}
              alt={tool.spec.displayName}
              width={40}
              height={40}
            />
          ) : null}
          <h3 className="ct-tile__title">{tool.spec.displayName}</h3>
        </div>
        <Label color={tool.spec.source === 'external' ? 'orange' : 'blue'}>{badge}</Label>
      </header>
      <LabelGroup className="ct-tile__labels" numLabels={3} aria-label={t('Security')}>
        {item.securityLevel ? (
          <Label isCompact color={LEVEL_COLOR[item.securityLevel]} title={t('Access level derived from the install manifests')}>
            {item.securityLevel}
          </Label>
        ) : null}
        {!tool.spec.security ? (
          <Label isCompact variant="outline" title={t('The tool does not declare what it needs (spec.security).')}>
            {t('Not declared')}
          </Label>
        ) : null}
        {item.publicOnly ? (
          <Label isCompact color="purple" title={t('From the public catalog; not in this storefront release.')}>
            {t('Public-only')}
          </Label>
        ) : null}
      </LabelGroup>
      <p className="ct-tile__desc">{tool.spec.description}</p>
      {/* The author credit only for catalog tools: anyone can write spec.upstream into a pasted external tool. */}
      {credit ? (
        <UpstreamCredit upstream={credit} issuesHref={issueHref} />
      ) : issueHref ? (
        <p className="ct-tile__meta">
          <ReportIssueLink href={issueHref} />
        </p>
      ) : null}
      <p className="ct-tile__meta">{t('Validated on OpenShift {{versions}}', { versions })}</p>
      {item.installedVersion ? (
        <p className="ct-tile__meta">{t('Installed {{version}}', { version: item.installedVersion })}</p>
      ) : null}
      {!installed && item.addVersion && !loading ? (
        <p className="ct-tile__meta">
          {item.addVersion.latest
            ? t('Latest {{version}}', { version: item.addVersion.version })
            : t('Add installs {{version}}', { version: item.addVersion.version })}
        </p>
      ) : null}
      {updateVer && !loading ? (
        <p className="ct-tile__update">{t('Update available ({{version}})', { version: updateVer })}</p>
      ) : null}
      {item.updateBlocked && !loading ? (
        <p className="ct-tile__meta" title={item.updateBlocked.reason}>
          {item.updateBlocked.storefrontFix
            ? t('{{version}} available; update the storefront first', { version: item.updateBlocked.version })
            : t('{{version}} available; this storefront can\'t install it', { version: item.updateBlocked.version })}
        </p>
      ) : null}
      {/* Until the synced catalog is in, the stats would be the local ones only. */}
      {!loading ? (
        <div className="ct-tile__stats">
          <div className="ct-stars" role="group" aria-label={t('Rating')}>
            {[1, 2, 3, 4, 5].map((n) => (
              <Star key={n} filled={n <= shown} onClick={() => onRate(n)} disabled={busy} />
            ))}
            <span className="ct-tile__stat-text" title={t('Average of all clusters that rated this tool')}>
              {mine ? t('Your rating {{stars}} · ', { stars: mine }) : ''}
              {t('avg {{avg}} ({{count}})', {
                avg: avg ? avg.toFixed(1) : '—',
                count: (preferPublic ? stats.publicRatingCount : stats.ratingCount) || stats.ratingCount || 0,
              })}
            </span>
          </div>
          <span className="ct-tile__stat-text">{t('{{count}} downloads', { count: downloads })}</span>
        </div>
      ) : null}
      <div className="ct-tile__actions">
        {enabled ? (
          <>
            {tool.spec.href ? (
              <Button variant="link" isInline onClick={() => navigate(tool.spec.href!)}>
                {t('Open')}
              </Button>
            ) : null}
            {updateVer ? (
              <Button variant="link" isInline onClick={onUpdate} isDisabled={busy} {...waiting}>
                {t('Update')}
              </Button>
            ) : null}
            {canPickVersion ? (
              <Button variant="link" isInline onClick={onChangeVersion} isDisabled={busy} {...waiting}>
                {t('Change version')}
              </Button>
            ) : null}
            <Button variant="link" isInline onClick={onRemove} isDisabled={busy}>
              {t('Remove')}
            </Button>
            {tool.spec.source === 'external' && onRemoveFromCatalog ? (
              <Button variant="link" isInline onClick={onRemoveFromCatalog} isDisabled={busy} isDanger>
                {t('Remove from catalog')}
              </Button>
            ) : null}
          </>
        ) : installed && item.enabledUnknown ? (
          <span className="ct-tile__meta">{t('Installed; whether it is enabled can\'t be read')}</span>
        ) : installed ? (
          <Button variant="link" isInline onClick={onEnable} isDisabled={busy}>
            {t('Enable')}
          </Button>
        ) : (
          <>
            <Button variant="link" isInline onClick={onAdd} isDisabled={busy} {...waiting}>
              {t('Add')}
            </Button>
            {canPickVersion ? (
              <Button variant="link" isInline onClick={onChangeVersion} isDisabled={busy} {...waiting}>
                {t('Choose version')}
              </Button>
            ) : null}
            {tool.spec.source === 'external' && onRemoveFromCatalog ? (
              <Button variant="link" isInline onClick={onRemoveFromCatalog} isDisabled={busy} isDanger>
                {t('Remove from catalog')}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </article>
  );
};

export default ExtensionTile;
