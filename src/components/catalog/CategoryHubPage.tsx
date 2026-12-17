import React, { FC, useState } from 'react';
import { DocumentTitle } from '@openshift-console/dynamic-plugin-sdk';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Button,
  EmptyState,
  EmptyStateBody,
  FormSelect,
  FormSelectOption,
  PageSection,
  SearchInput,
  Stack,
  StackItem,
  Title,
  Toolbar,
  ToolbarContent,
  ToolbarItem,
} from '@patternfly/react-core';
import { PlusCircleIcon } from '@patternfly/react-icons';
import { Link } from 'react-router-dom-v5-compat';
import CommunityDisclaimer from '../CommunityDisclaimer';
import {
  CatalogItem,
  CatalogSort,
  ToolCategory,
  compatibleSemvers,
  findToolVersion,
  findVersionForSemver,
  pickToolVersion,
} from '../../utils/catalog-types';
import { installableDefault, peekDeployYaml, pickerBlockers } from '../../utils/catalog-actions';
import { isBareMetalHostsTool } from '../../utils/metal3-provisioning';
import {
  pvcSummariesFromYaml,
  suggestedStorageClassFromYaml,
  yamlHasPersistentVolumeClaim,
} from '../../utils/apply-yaml';
import { useCatalog } from './useCatalog';
import ExtensionTile from './ExtensionTile';
import { AddExternalModal } from './AddExternalModal';
import { AddExtensionModal, AddExtensionModalState } from './AddExtensionModal';
import { InstallReviewModal } from './InstallReviewModal';
import './catalog.css';

const I18N = 'plugin__oct-storefront';
const POLICY_PAGE = '/community-tools/management/policy';

const HUB_COPY: Record<ToolCategory, { title: string; description: string }> = {
  compute: {
    title: 'Compute',
    description: 'Tools for machines, nodes, and related workflows.',
  },
  storage: {
    title: 'Storage',
    description: 'Tools for persistent storage and data services.',
  },
  network: {
    title: 'Network',
    description: 'Tools for cluster and node networking.',
  },
  management: {
    title: 'Management',
    description: 'Tools for cluster operations and configuration.',
  },
};

/** The preferred choice, or else the first the storefront can install; the preferred one when none can. */
function firstInstallable(preferred: string, choices: string[], blocked: Record<string, string>): string {
  return [preferred, ...choices].find((v) => v && !blocked[v]) || preferred;
}

export const CategoryHubPage: FC<{ category: ToolCategory }> = ({ category }) => {
  const { t } = useTranslation(I18N);
  const copy = HUB_COPY[category];
  const catalog = useCatalog(category);
  const [externalOpen, setExternalOpen] = useState(false);
  const [addConfirm, setAddConfirm] = useState<(AddExtensionModalState & { item: CatalogItem }) | null>(
    null,
  );
  const title = t(copy.title);

  const requestAdd = (item: CatalogItem, opts: { pickVersion?: boolean } = {}) => {
    const picked = pickToolVersion(item.tool.spec, catalog.clusterVersion);
    const yaml = peekDeployYaml(item.tool, picked.version);
    const hasPvc = yamlHasPersistentVolumeClaim(yaml);
    const semvers = compatibleSemvers(item.tool.spec, catalog.clusterVersion);
    const needsWatchAllNamespaces = isBareMetalHostsTool(item.tool);
    const needsVersion =
      picked.status === 'choose' ||
      picked.status === 'unsupported' ||
      picked.status === 'pinned-incompatible';
    // One click installs the default pick, or the newest version this storefront can
    // install when it can't install that one; the picker explains when none can.
    const oneClick = installableDefault(item.tool, picked.version, catalog.clusterVersion);
    if (!opts.pickVersion && !needsVersion && !hasPvc && !needsWatchAllNamespaces && oneClick !== null) {
      catalog.add(item, oneClick);
      return;
    }
    const suggested =
      item.tool.spec.storageClassName !== undefined
        ? item.tool.spec.storageClassName
        : suggestedStorageClassFromYaml(yaml);
    const defaultSemver = picked.version?.version || semvers[0] || picked.available[0] || '';
    const choices = needsVersion ? picked.available : semvers;
    const { blocked, notes } = pickerBlockers(item.tool, choices, catalog.clusterVersion, needsVersion);
    const preferred = needsVersion ? picked.available[0] || defaultSemver : defaultSemver;
    setAddConfirm({
      item,
      mode: 'add',
      displayName: item.tool.spec.displayName,
      clusterMinor: picked.clusterMinor,
      available: picked.available,
      versionChoices: semvers,
      unsupported: picked.status !== 'choose' && needsVersion,
      selectedVersion: firstInstallable(preferred, choices, blocked),
      blockedVersions: blocked,
      blockedNotes: notes,
      installedVersion: item.installedVersion,
      needsVersion,
      needsStorageClass: hasPvc,
      storageClass: suggested || '',
      pvcSummaries: pvcSummariesFromYaml(yaml),
      needsWatchAllNamespaces,
      enableWatchAllNamespaces: true,
    });
  };

  const requestChangeVersion = (item: CatalogItem) => {
    if (!item.enabled) {
      requestAdd(item, { pickVersion: true });
      return;
    }
    const picked = pickToolVersion(item.tool.spec, catalog.clusterVersion);
    const yaml = peekDeployYaml(item.tool, picked.version);
    const semvers = compatibleSemvers(item.tool.spec, catalog.clusterVersion);
    const installed = item.installedVersion || '';
    const defaultSemver =
      (installed && semvers.includes(installed) ? installed : null) ||
      picked.version?.version ||
      semvers[0] ||
      '';
    const { blocked, notes } = pickerBlockers(item.tool, semvers, catalog.clusterVersion);
    setAddConfirm({
      item,
      mode: 'change',
      displayName: item.tool.spec.displayName,
      clusterMinor: picked.clusterMinor,
      available: picked.available,
      versionChoices: semvers,
      unsupported: false,
      selectedVersion: firstInstallable(defaultSemver, semvers, blocked),
      blockedVersions: blocked,
      blockedNotes: notes,
      installedVersion: installed,
      needsVersion: false,
      needsStorageClass: false,
      storageClass: '',
      pvcSummaries: pvcSummariesFromYaml(yaml),
      needsWatchAllNamespaces: false,
      enableWatchAllNamespaces: true,
    });
  };

  const confirmAdd = () => {
    if (!addConfirm) return;
    const spec = addConfirm.item.tool.spec;
    const cluster = catalog.clusterVersion;
    const version = addConfirm.needsVersion
      ? findToolVersion(spec, addConfirm.selectedVersion)
      : findVersionForSemver(spec, addConfirm.selectedVersion, cluster) ||
        (() => {
          const picked = pickToolVersion(spec, cluster);
          return picked.status === 'matched' || picked.status === 'single'
            ? picked.version
            : findToolVersion(spec, addConfirm.selectedVersion);
        })();
    const isUpdate = addConfirm.mode === 'change' || Boolean(addConfirm.item.enabled);
    if (isUpdate) {
      catalog.update(addConfirm.item, version);
    } else {
      catalog.add(addConfirm.item, version, {
        ...(addConfirm.needsStorageClass ? { storageClassName: addConfirm.storageClass } : {}),
        ...(addConfirm.needsWatchAllNamespaces
          ? { enableWatchAllNamespaces: addConfirm.enableWatchAllNamespaces }
          : {}),
      });
    }
    setAddConfirm(null);
  };

  return (
    <>
      <DocumentTitle>{`${t('Community Tools')} · ${title}`}</DocumentTitle>
      <PageSection>
        <Stack hasGutter>
          <StackItem>
            <Title headingLevel="h1">{title}</Title>
            <p className="ct-lead">{t(copy.description)}</p>
          </StackItem>
          <StackItem>
            <CommunityDisclaimer />
          </StackItem>
          <StackItem className="ct-sync-line">
            {catalog.sync.checkedAt
              ? t('Catalog checked {{time}}', { time: new Date(catalog.sync.checkedAt).toLocaleString() })
              : t('Catalog not checked yet')}{' '}
            <Button variant="link" isInline onClick={catalog.checkNow} isLoading={catalog.checking} isDisabled={catalog.checking}>
              {t('Check for updates')}
            </Button>
            {' · '}
            <Link to={POLICY_PAGE}>{t('Cluster policy')}</Link>
          </StackItem>
          {catalog.cacheError ? (
            <StackItem>
              <Alert isInline variant="warning" title={t('Can\'t read the catalog cache')}>
                {t(
                  'ConfigMap community-tools-cache in oct-storefront: {{reason}}. The bundled catalog is shown; installed versions, stats and the last check are unknown.',
                  { reason: catalog.cacheError },
                )}
              </Alert>
            </StackItem>
          ) : !catalog.loading && !catalog.sync.ok ? (
            <StackItem>
              <Alert isInline variant="info" title={t('Catalog stats are local — public catalog unreachable.')}>
                {catalog.sync.message ||
                  t('Browsing and Add/Remove still work from the on-cluster cache and bundled catalog.')}
              </Alert>
            </StackItem>
          ) : null}
          {catalog.policyState?.warnings.length ? (
            <StackItem>
              <Alert isInline variant="warning" title={t('Cluster policy')}>
                {catalog.policyState.warnings.join(' ')} <Link to={POLICY_PAGE}>{t('View the cluster policy')}</Link>
              </Alert>
            </StackItem>
          ) : null}
          {catalog.error ? (
            <StackItem>
              <Alert isInline variant="danger" title={t('Action failed')}>
                {catalog.error}
              </Alert>
            </StackItem>
          ) : null}
          {catalog.notice ? (
            <StackItem>
              <Alert isInline variant="success" title={t('Success')}>
                {catalog.notice}
              </Alert>
            </StackItem>
          ) : null}
          {catalog.warning ? (
            <StackItem>
              <Alert isInline variant="warning" title={t('Warning')}>
                {catalog.warning}
              </Alert>
            </StackItem>
          ) : null}
          <StackItem>
            <Toolbar>
              <ToolbarContent>
                <ToolbarItem>
                  <SearchInput
                    aria-label={t('Search extensions')}
                    value={catalog.query}
                    onChange={(_e, v) => catalog.setQuery(v)}
                    onClear={() => catalog.setQuery('')}
                    placeholder={t('Search by name')}
                  />
                </ToolbarItem>
                <ToolbarItem>
                  <FormSelect
                    id={`ct-sort-${category}`}
                    value={catalog.sort}
                    onChange={(_e, v) => catalog.setSort(v as CatalogSort)}
                    aria-label={t('Sort')}
                  >
                    <FormSelectOption value="name" label={t('Name')} />
                    <FormSelectOption value="downloads" label={t('Downloads')} />
                    <FormSelectOption value="rating" label={t('Rating')} />
                  </FormSelect>
                </ToolbarItem>
                <ToolbarItem>
                  <FormSelect
                    id={`ct-ocp-${category}`}
                    value={catalog.versionFilter}
                    onChange={(_e, v) => catalog.setVersionFilter(v)}
                    aria-label={t('Filter by OpenShift version')}
                  >
                    <FormSelectOption value="" label={t('All OpenShift versions')} />
                    {catalog.clusterVersion ? (
                      <FormSelectOption
                        value={catalog.clusterVersion}
                        label={t('This cluster ({{version}})', { version: catalog.clusterVersion })}
                      />
                    ) : null}
                    {catalog.catalogMinors
                      .filter((m) => m !== catalog.clusterVersion)
                      .map((m) => (
                        <FormSelectOption key={m} value={m} label={m} />
                      ))}
                  </FormSelect>
                </ToolbarItem>
                <ToolbarItem>
                  <Button variant="secondary" onClick={() => setExternalOpen(true)}>
                    {t('Add external extension')}
                  </Button>
                </ToolbarItem>
              </ToolbarContent>
            </Toolbar>
          </StackItem>
          <StackItem>
            {catalog.items.length === 0 ? (
              <EmptyState titleText={t('No extensions in this category')} headingLevel="h2" icon={PlusCircleIcon}>
                <EmptyStateBody>
                  {t(
                    'Community extensions are listed in catalog/community.yaml. Add an external CommunityTool YAML, or contribute a catalog PR. See AGENTS.md.',
                  )}
                </EmptyStateBody>
              </EmptyState>
            ) : (
              <div className="ct-grid">
                {catalog.items.map((item) => (
                  <ExtensionTile
                    key={item.id}
                    item={item}
                    preferPublic={catalog.preferPublic}
                    busy={catalog.busyId === item.id}
                    loading={catalog.loading}
                    onAdd={() => requestAdd(item)}
                    onEnable={() => catalog.enable(item)}
                    onUpdate={() => catalog.update(item)}
                    onChangeVersion={() => requestChangeVersion(item)}
                    onRemove={() => catalog.remove(item)}
                    onRemoveFromCatalog={
                      item.tool.spec.source === 'external'
                        ? () => catalog.removeFromCatalog(item)
                        : undefined
                    }
                    onRate={(stars) => catalog.rate(item, stars)}
                    openshift={catalog.clusterRelease || catalog.clusterVersion}
                  />
                ))}
              </div>
            )}
          </StackItem>
        </Stack>
      </PageSection>
      <AddExternalModal
        isOpen={externalOpen}
        onClose={() => setExternalOpen(false)}
        onSubmit={catalog.addExternal}
      />
      <AddExtensionModal
        state={addConfirm}
        onChange={(next) =>
          setAddConfirm((cur) => (cur ? { ...cur, ...next, item: cur.item } : cur))
        }
        onClose={() => setAddConfirm(null)}
        onConfirm={confirmAdd}
      />
      <InstallReviewModal
        prep={catalog.review?.prep || null}
        onConfirm={() => catalog.review?.confirm()}
        onCancel={catalog.cancelReview}
      />
    </>
  );
};

export default CategoryHubPage;
