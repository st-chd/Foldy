import {
    closeOpenFolderMenus,
    notifyStaleChange,
    renderFolderDividers,
    updateFolderCount,
} from './folder-ui.js';
import { createPromptBundleActions, createPromptSortables, promptOrderIds } from './prompt-bundles.js';
import {
    isFolderLocked,
    layoutFollowingExternalOrder,
    layoutWithAddedFolder,
    layoutWithFolderDividers,
    layoutWithFolderLocked,
    layoutWithItemsMovedToFolder,
    layoutWithMovedFolder,
    layoutWithUpdatedFolder,
    normalizeLayout,
    orderItemsByLayout,
    removeFolder,
    rootItemIds,
} from './model.js';

export function reconcilePromptOrder(layout, manager) {
    const order = manager.getPromptOrderForCharacter(manager.activeCharacter);
    const freshLayout = normalizeLayout(layout, promptOrderIds(manager));
    const reordered = orderItemsByLayout(freshLayout, order, entry => entry?.identifier);
    order.splice(0, order.length, ...reordered);
    return freshLayout;
}

// 잠긴 폴더의 프롬프트는 끌기·연결 해제·토글을 없애고, 내용을 볼 수 있게 연필만 남긴다.
function lockPromptItem(item) {
    item.classList.add('foldy-locked-item');
    item.querySelector(':scope > .drag-handle')?.classList.replace('drag-handle', 'foldy-locked-handle');
    // 연필이 없는 항목도 빈 칸은 남겨 토큰 수 위치를 다른 줄과 맞춘다.
    const controls = item.querySelector(':scope > span > .prompt_manager_prompt_controls');
    controls?.querySelectorAll(':scope > :not(.prompt-manager-edit-action)').forEach(element => element.remove());
}

function setPromptToolbarSummary(toolbar, layout, visibleItemIds = null) {
    if (!toolbar || !layout) return;
    const summary = document.createElement('span');
    summary.className = 'foldy-toolbar-summary';
    const folderCount = layout.folders?.length || 0;
    const unfiledCount = rootItemIds(layout).filter(id => !visibleItemIds || visibleItemIds.has(String(id))).length;
    summary.textContent = '폴더 ' + folderCount + ' / 미분류 ' + unfiledCount;
    summary.title = '폴더: ' + folderCount + ', 미분류 항목: ' + unfiledCount;
    toolbar.prepend(summary);
}

function placePromptToolbar(toolbar, rangeBlock) {
    if (!toolbar || !rangeBlock) return;
    const list = rangeBlock.querySelector('#completion_prompt_manager_list');
    if (list) rangeBlock.insertBefore(toolbar, list);
}

function createPromptInstaller({
    waitUntilCondition,
    promptManager,
    promptPresetManager,
    promptOwnerKey,
    promptContextReady,
    settings,
    featureEnabled,
    saveSettingsDebounced,
    debugLog,
    restorePromptLayoutOrder,
    followExternalPromptOrder,
    enhancePromptList,
    setupPromptSortables,
}) {
    let originalRenderItems = null;
    let originalMakeDraggable = null;
    let renderQueue = Promise.resolve();

    async function installPromptIntegration() {
        await waitUntilCondition(() => promptManager && promptPresetManager(), 30000, 100);
        const manager = promptManager;
        if (typeof manager.renderPromptManagerListItems !== 'function' || typeof manager.makeDraggable !== 'function') {
            settings().features.prompts = false;
            saveSettingsDebounced();
            debugLog('Prompt folder initialization API is missing', {
                renderPromptManagerListItems: typeof manager.renderPromptManagerListItems,
                makeDraggable: typeof manager.makeDraggable,
            });
            toastr.error('현재 SillyTavern 버전과 호환되지 않아 프롬프트 폴더를 비활성화했습니다.');
            return;
        }
        if (!originalRenderItems) originalRenderItems = manager.renderPromptManagerListItems.bind(manager);
        if (!originalMakeDraggable) originalMakeDraggable = manager.makeDraggable.bind(manager);
        if (manager.__foldyInstalled) return;
        manager.__foldyInstalled = true;

        manager.renderPromptManagerListItems = function (...args) {
            const render = async () => {
                if (!manager.__foldyInstalled) return;
                if (!promptContextReady() && !featureEnabled('prompts')) {
                    await originalRenderItems.apply(this, args);
                    return;
                }
                if (!promptContextReady()) return;
                restorePromptLayoutOrder();
                const owner = promptOwnerKey();
                const order = manager.getPromptOrderForCharacter(manager.activeCharacter);
                await originalRenderItems.apply(this, args);
                // 템플릿을 기다리는 동안 프리셋이 바뀌면 새 소유자의 저장값을 건드리지 않는다.
                if (!promptContextReady() || owner !== promptOwnerKey()
                    || order !== manager.getPromptOrderForCharacter(manager.activeCharacter)) return;
                if (!featureEnabled('prompts')) return;
                try {
                    await enhancePromptList(manager);
                } catch (error) {
                    debugLog('Prompt folder rendering failed', error);
                    toastr.error('프롬프트 폴더를 표시하지 못해 원래 프롬프트 목록으로 되돌렸습니다.');
                    await originalRenderItems.apply(this, args);
                }
            };
            const pending = renderQueue.then(render);
            renderQueue = pending.catch(() => {});
            return pending;
        };
        manager.makeDraggable = function (...args) {
            const result = originalMakeDraggable.apply(this, args);
            if (featureEnabled('prompts') && promptContextReady()) {
                try {
                    setupPromptSortables(manager);
                } catch (error) {
                    debugLog('Prompt folder sorting initialization failed', error);
                }
            }
            return result;
        };
        // 확장을 다시 켠 경우처럼, 꺼져 있던 동안 바뀐 순서는 저장된 배치로 되돌리지 않는다.
        followExternalPromptOrder();
        manager.render(false);
    }

    async function teardownPromptIntegration() {
        const manager = promptManager;
        if (!manager?.__foldyInstalled) return;
        delete manager.__foldyInstalled;
        await renderQueue;
        if (originalRenderItems) manager.renderPromptManagerListItems = originalRenderItems;
        if (originalMakeDraggable) manager.makeDraggable = originalMakeDraggable;
        document.querySelector('.foldy-toolbar[data-foldy-toolbar="prompt"]')?.remove();
        await manager.render(false);
    }

    return { installPromptIntegration, teardownPromptIntegration };
}

export function createPromptIntegration({
    settings,
    saveSettingsDebounced,
    waitUntilCondition,
    getSortableDelay,
    promptManager,
    promptPresetManager,
    promptOwnerKey,
    promptContextReady = () => true,
    promptOwnerKeyForName,
    promptExportName,
    currentPromptPresetSettings,
    featureEnabled,
    debugLog,
    requestBundleExportMode,
    downloadJson,
    readJsonFile,
    assertBundle,
    assertPromptBundleShape,
    confirmText,
    shouldRejectDomLayout,
    ownerCollapsed,
    collapseNewFolder,
    ensureToolbar,
    createRootBulkMoveButton,
    createCollapseButtons,
    createBundleButtons,
    requestFolderSettings,
    confirmFolderDelete,
    requestFlexibleBulkMove,
    requestFolderDividers,
    requestNewFolder,
    attachMoveToFolderButton,
    createFolderElement,
}) {
    let currentPromptLayout = null;
    let currentPromptOwner = null;

    function readPromptLayout(manager = promptManager, normalizeOptions = {}) {
        if (!promptContextReady()) throw new Error('프리셋이 변경되어 폴더 배치를 읽지 않았습니다.');
        const owner = promptOwnerKey();
        const raw = settings().layouts.prompts[owner];
        return { owner, hasStoredLayout: raw !== undefined, layout: normalizeLayout(raw, promptOrderIds(manager), normalizeOptions) };
    }

    function restorePromptLayoutOrder(manager = promptManager, force = false) {
        if (!manager?.activeCharacter || !featureEnabled('prompts') || !promptContextReady()) return;
        if (!force && currentPromptOwner === promptOwnerKey()) return;
        // 본체의 완료 리스너보다 먼저 실행되므로 기본 참조를 정리한 뒤 순서를 복원한다.
        manager.sanitizeServiceSettings?.();
        const { owner, hasStoredLayout, layout } = readPromptLayout(manager);
        if (hasStoredLayout) {
            reconcilePromptOrder(layout, manager);
            saveSettingsDebounced();
        }
        currentPromptLayout = layout;
        currentPromptOwner = owner;
    }

    function layoutFollowingPromptOrder(storedLayout, manager) {
        return layoutFollowingExternalOrder(storedLayout, promptOrderIds(manager), {
            onSkip: detail => debugLog('외부에서 바뀐 프롬프트 순서를 따라가지 않았습니다.', detail),
        });
    }

    // 프리셋 전환이 아니라 Foldy가 꺼져 있다가 처음 보는 순서라면 그 순서를 따른다.
    function followExternalPromptOrder(manager = promptManager) {
        if (!manager?.activeCharacter || !featureEnabled('prompts') || !promptContextReady()) return;
        if (currentPromptOwner === promptOwnerKey()) return;
        manager.sanitizeServiceSettings?.();
        const { owner, hasStoredLayout, layout: storedLayout } = readPromptLayout(manager);
        const layout = layoutFollowingPromptOrder(storedLayout, manager);
        if (hasStoredLayout) {
            if (layout !== storedLayout) settings().layouts.prompts[owner] = layout;
            // 따라가지 못한 순서만 저장된 배치에 맞춘다.
            reconcilePromptOrder(layout, manager);
            saveSettingsDebounced();
        }
        currentPromptLayout = layout;
        currentPromptOwner = owner;
    }

    async function persistPromptLayout(owner, layout, manager = promptManager) {
        if (!promptContextReady() || owner !== promptOwnerKey()) {
            throw new Error('프리셋이 변경되어 이전 폴더 배치를 저장하지 않았습니다.');
        }
        const freshLayout = reconcilePromptOrder(layout, manager);
        settings().layouts.prompts[owner] = freshLayout;
        currentPromptLayout = freshLayout;
        currentPromptOwner = owner;
        saveSettingsDebounced();
        await manager.saveServiceSettings();
    }

    const {
        exportPromptBundle,
        importPromptBundle,
    } = createPromptBundleActions({
        settings,
        saveSettingsDebounced,
        waitUntilCondition,
        promptOwnerKey,
        promptContextReady,
        promptOwnerKeyForName,
        promptExportName,
        promptPresetManager,
        currentPromptPresetSettings,
        readPromptLayout,
        persistPromptLayout,
        getCurrentPromptLayout: () => currentPromptOwner === promptOwnerKey() ? currentPromptLayout : null,
        setCurrentPromptLayout: layout => { currentPromptLayout = layout; currentPromptOwner = promptOwnerKey(); },
        requestBundleExportMode,
        downloadJson,
        readJsonFile,
        assertBundle,
        assertPromptBundleShape,
        confirmText,
    });

    const { setupPromptSortables } = createPromptSortables({
        getSortableDelay,
        promptOwnerKey,
        getCurrentPromptLayout: () => currentPromptLayout,
        setCurrentPromptLayout: layout => { currentPromptLayout = layout; },
        persistPromptLayout,
        shouldRejectDomLayout,
        debugLog,
    });

    async function enhancePromptList(manager) {
        const list = manager.listElement;
        if (!list || !featureEnabled('prompts') || !promptContextReady()) return;
        const { owner, hasStoredLayout, layout: storedLayout } = readPromptLayout(manager);
        // 프리셋을 다시 불러올 때의 평면 순서는 저장된 폴더 배치를 덮어쓰는 외부 드래그가 아니다.
        const activated = owner !== currentPromptOwner;
        const layout = activated ? storedLayout : layoutFollowingPromptOrder(storedLayout, manager);
        // 저장값이 없는 기본 배치는 화면에서만 계산해 초기화 직후 root가 다시 생기지 않게 한다.
        if (hasStoredLayout && layout !== storedLayout) {
            settings().layouts.prompts[owner] = layout;
            saveSettingsDebounced();
        }
        currentPromptLayout = layout;
        currentPromptOwner = owner;
        list.classList.add('foldy-prompt-root');

        closeOpenFolderMenus(list);
        const promptEnabledById = new Map(manager.getPromptOrderForCharacter(manager.activeCharacter)
            .map(entry => [String(entry.identifier), entry.enabled === true]));
        const itemMap = new Map([...list.querySelectorAll('[data-pm-identifier]')].map(element => [element.dataset.pmIdentifier, element]));
        const visiblePromptIds = new Set(itemMap.keys());
        itemMap.forEach(element => element.remove());
        const collapsed = ownerCollapsed('prompt', owner);
        const folderMap = new Map(layout.folders.map(folder => [folder.id, folder]));

        const rerender = () => manager.render(false);
        const promptContextChanged = activeLayout => !promptContextReady() || activeLayout !== currentPromptLayout || promptOwnerKey() !== owner;
        const rerenderIfPromptContextChanged = activeLayout => {
            if (!promptContextChanged(activeLayout)) return false;
            notifyStaleChange();
            rerender();
            return true;
        };
        const onEdit = async id => {
            const activeLayout = currentPromptLayout;
            const folder = activeLayout.folders.find(value => value.id === id);
            if (!folder) return;
            const candidates = [...itemMap.entries()].map(([itemId, element]) => ({
                id: itemId,
                label: element.querySelector('.completion_prompt_manager_prompt_name')?.textContent?.trim() || itemId,
            }));
            const values = await requestFolderSettings(activeLayout, folder, candidates, { kind: 'prompts' });
            if (!values) return;
            if (rerenderIfPromptContextChanged(activeLayout)) return;
            const { applyStyleToAll, afterKey, ...folderValues } = values;
            const updated = layoutWithUpdatedFolder(activeLayout, folder.id, folderValues, { applyStyleToAll });
            const moved = layoutWithMovedFolder(updated.layout, folder.id, afterKey);
            await persistPromptLayout(owner, moved.layout, manager);
            rerender();
        };
        const onDelete = async id => {
            const activeLayout = currentPromptLayout;
            const folder = activeLayout.folders.find(value => value.id === id);
            if (!folder) return;
            const deletableIds = new Set(folder.items.filter(itemId => {
                const prompt = manager.getPromptById(itemId);
                return prompt && manager.isPromptDeletionAllowed(prompt);
            }));
            const mode = await confirmFolderDelete(folder.name, '프롬프트 항목', {
                protectedCount: folder.items.length - deletableIds.size,
            });
            if (!mode) return;
            if (rerenderIfPromptContextChanged(activeLayout)) return;
            if (mode === 'contents') {
                manager.serviceSettings.prompts = manager.serviceSettings.prompts.filter(prompt => !deletableIds.has(prompt.identifier));
                for (const entry of manager.serviceSettings.prompt_order) {
                    entry.order = entry.order.filter(prompt => !deletableIds.has(prompt.identifier));
                }
            }
            const removedLayout = removeFolder(activeLayout, id);
            const nextLayout = normalizeLayout(removedLayout, promptOrderIds(manager), { preserveUnrootedFolders: false });
            await persistPromptLayout(owner, nextLayout, manager);
            rerender();
        };

        for (const node of layout.root) {
            if (node.type === 'item') {
                const item = itemMap.get(node.id);
                if (item) {
                    attachMoveToFolderButton(item, {
                        kind: 'prompt',
                        layout: currentPromptLayout,
                        itemId: node.id,
                        onMove: async movedLayout => {
                            if (promptOwnerKey() !== owner) {
                                notifyStaleChange();
                                rerender();
                                return;
                            }
                            currentPromptLayout = movedLayout;
                            await persistPromptLayout(owner, movedLayout, manager);
                            rerender();
                        },
                    });
                    list.append(item);
                }
                continue;
            }
            const folder = folderMap.get(node.id);
            if (!folder) continue;
            const folderElement = createFolderElement(folder, {
                kind: 'prompt',
                owner,
                collapsed,
                onEdit,
                onDelete,
                onBulkMove: async id => {
                    const activeLayout = currentPromptLayout;
                    const labels = new Map([...itemMap.entries()].map(([itemId, element]) => [
                        String(itemId),
                        element.querySelector('.completion_prompt_manager_prompt_name')?.textContent?.trim() || String(itemId),
                    ]));
                    const values = await requestFlexibleBulkMove(activeLayout, id, labels);
                    if (!values) return;
                    if (rerenderIfPromptContextChanged(activeLayout)) return;
                    const result = layoutWithItemsMovedToFolder(activeLayout, values.itemIds, values.targetFolderId);
                    if (!result.changed) return;
                    await persistPromptLayout(owner, result.layout, manager);
                    rerender();
                },
                itemIdFromElement: item => item.dataset?.pmIdentifier,
                onDividersChange: async (folderId, dividers) => {
                    const activeLayout = currentPromptLayout;
                    if (rerenderIfPromptContextChanged(activeLayout)) return;
                    const result = layoutWithFolderDividers(activeLayout, folderId, dividers);
                    if (result.changed) await persistPromptLayout(owner, result.layout, manager);
                    rerender();
                },
                onLockToggle: async (id, locked) => {
                    const activeLayout = currentPromptLayout;
                    if (rerenderIfPromptContextChanged(activeLayout)) return;
                    const result = layoutWithFolderLocked(activeLayout, id, locked);
                    if (!result.changed) return;
                    await persistPromptLayout(owner, result.layout, manager);
                    rerender();
                },
                onEditDividers: async id => {
                    const activeLayout = currentPromptLayout;
                    const target = activeLayout.folders.find(value => value.id === id);
                    const labels = new Map([...itemMap.entries()].map(([itemId, element]) => [
                        String(itemId),
                        element.querySelector('.completion_prompt_manager_prompt_name')?.textContent?.trim() || String(itemId),
                    ]));
                    const dividers = await requestFolderDividers(target, labels);
                    if (!dividers) return;
                    if (rerenderIfPromptContextChanged(activeLayout)) return;
                    const result = layoutWithFolderDividers(activeLayout, id, dividers);
                    if (!result.changed) return;
                    await persistPromptLayout(owner, result.layout, manager);
                    rerender();
                },
            });
            const items = folderElement.querySelector('.foldy-folder-items');
            folder.items.forEach(id => {
                const item = itemMap.get(id);
                if (item && isFolderLocked(folder)) {
                    lockPromptItem(item);
                    items.append(item);
                } else if (item) {
                    attachMoveToFolderButton(item, {
                        kind: 'prompt',
                        layout: currentPromptLayout,
                        itemId: id,
                        onMove: async movedLayout => {
                            if (promptOwnerKey() !== owner) {
                                notifyStaleChange();
                                rerender();
                                return;
                            }
                            currentPromptLayout = movedLayout;
                            await persistPromptLayout(owner, movedLayout, manager);
                            rerender();
                        },
                    });
                    items.append(item);
                }
            });
            renderFolderDividers(folderElement, folder);
            updateFolderCount(folderElement, {
                itemIdFromElement: item => item.dataset.pmIdentifier,
                isItemEnabled: id => promptEnabledById.get(String(id)) === true,
            });
            list.append(folderElement);
        }

        const rangeBlock = list.closest('.range-block');
        const toolbar = ensureToolbar(rangeBlock, 'prompt', async () => {
            const activeLayout = currentPromptLayout;
            const promptsById = new Map((manager.serviceSettings.prompts || [])
                .filter(prompt => prompt?.identifier)
                .map(prompt => [String(prompt.identifier), prompt]));
            const candidates = rootItemIds(activeLayout)
                .filter(id => visiblePromptIds.has(String(id)))
                .map(id => ({
                    id,
                    label: promptsById.get(id)?.name || id,
                }));
            const values = await requestNewFolder(activeLayout, candidates, { kind: 'prompts' });
            if (!values) return;
            if (rerenderIfPromptContextChanged(activeLayout)) return;
            const result = layoutWithAddedFolder(activeLayout, values.name, values.itemIds, undefined, { afterKey: values.afterKey });
            collapseNewFolder('prompt', owner, result.folder.id);
            await persistPromptLayout(owner, result.layout, manager);
            rerender();
        }, [
            createRootBulkMoveButton(async () => {
                const activeLayout = currentPromptLayout;
                const labels = new Map([...itemMap.entries()].map(([itemId, element]) => [
                    String(itemId),
                    element.querySelector('.completion_prompt_manager_prompt_name')?.textContent?.trim() || String(itemId),
                ]));
                const values = await requestFlexibleBulkMove(activeLayout, null, labels);
                if (!values) return;
                if (rerenderIfPromptContextChanged(activeLayout)) return;
                const result = layoutWithItemsMovedToFolder(activeLayout, values.itemIds, values.targetFolderId);
                if (!result.changed) return;
                await persistPromptLayout(owner, result.layout, manager);
                rerender();
            }),
            ...createCollapseButtons('prompt', owner, () => currentPromptLayout, async () => rerender()),
            ...createBundleButtons(() => exportPromptBundle(manager), () => importPromptBundle(manager)),
        ]);
        setPromptToolbarSummary(toolbar, currentPromptLayout, visiblePromptIds);
        placePromptToolbar(toolbar, rangeBlock);
    }

    const { installPromptIntegration, teardownPromptIntegration } = createPromptInstaller({
        waitUntilCondition,
        promptManager,
        promptPresetManager,
        promptOwnerKey,
        promptContextReady,
        settings,
        featureEnabled,
        saveSettingsDebounced,
        debugLog,
        restorePromptLayoutOrder,
        followExternalPromptOrder,
        enhancePromptList,
        setupPromptSortables,
    });

    return {
        installPromptIntegration,
        teardownPromptIntegration,
        renderPrompts: () => promptManager?.render?.(false),
        readPromptLayout,
        persistPromptLayout,
        restorePromptLayoutOrder: () => restorePromptLayoutOrder(promptManager, true),
        followExternalPromptOrder: () => followExternalPromptOrder(promptManager),
        invalidatePromptLayout: () => { currentPromptOwner = null; },
    };
}
