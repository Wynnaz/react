// @ts-nocheck — vendored bot code with known upstream type gaps; see AGENTS.md
import React from 'react';
import classNames from 'classnames';
import { observer } from 'mobx-react-lite';
import { botNotification } from '@/components/bot-notification/bot-notification';
import { notification_message } from '@/components/bot-notification/bot-notification-utils';
import { useStore } from '@/hooks/useStore';
import { localize } from '@deriv-com/translations';
import { useDevice } from '@deriv-com/ui';
import { TBlocklyEvents } from 'Types';
import LoadModal from '../../components/load-modal';
import SaveModal from '../dashboard/bot-list/save-modal';
import BotBuilderTourHandler from '../tutorials/dbot-tours/bot-builder-tour';
import QuickStrategy1 from './quick-strategy';
import WorkspaceWrapper from './workspace-wrapper';
import HigherLowerHedge from './higher-lower-hedge';

const BotBuilder = observer(() => {
    const { dashboard, app, run_panel, toolbar, quick_strategy, blockly_store } = useStore();
    const { active_tab, active_tour, is_preview_on_popup } = dashboard;
    const { is_open } = quick_strategy;
    const { is_running } = run_panel;
    const { is_loading } = blockly_store;
    const is_blockly_listener_registered = React.useRef(false);
    const is_blockly_delete_listener_registered = React.useRef(false);
    const { isDesktop } = useDevice();
    const { onMount, onUnmount } = app;
    const el_ref = React.useRef<HTMLInputElement | null>(null);
    const [show_higher_lower_hedge, setShowHigherLowerHedge] = React.useState(false);
    let deleted_block_id: null | string = null;

    React.useEffect(() => {
        onMount();
        return () => onUnmount();
    }, [onMount, onUnmount]);

    React.useEffect(() => {
        const workspace = window.Blockly?.derivWorkspace;
        if (workspace && is_running && !is_blockly_listener_registered.current) {
            is_blockly_listener_registered.current = true;
            workspace.addChangeListener(handleBlockChangeOnBotRun);
        } else {
            removeBlockChangeListener();
        }
        return () => {
            if (workspace && is_blockly_listener_registered.current) removeBlockChangeListener();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [is_running]);

    const handleBlockChangeOnBotRun = (e: Event) => {
        const { is_reset_button_clicked } = toolbar;
        if (e.type !== 'selected' && !is_reset_button_clicked) {
            botNotification(notification_message().workspace_change);
            removeBlockChangeListener();
        } else if (is_reset_button_clicked) removeBlockChangeListener();
    };

    const removeBlockChangeListener = () => {
        is_blockly_listener_registered.current = false;
        window.Blockly?.derivWorkspace?.removeChangeListener(handleBlockChangeOnBotRun);
    };

    React.useEffect(() => {
        const workspace = window.Blockly?.derivWorkspace;
        if (workspace && !is_blockly_delete_listener_registered.current) {
            is_blockly_delete_listener_registered.current = true;
            workspace.addChangeListener(handleBlockDelete);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [is_loading]);

    const handleBlockDelete = (e: TBlocklyEvents) => {
        const { is_reset_button_clicked, setResetButtonState } = toolbar;
        if (e.type === 'undo') { deleted_block_id = null; return; }
        if (e.type === 'delete' && !is_reset_button_clicked) deleted_block_id = e.blockId;
        if (e.type === 'selected' && deleted_block_id === e.oldElementId) {
            handleBlockDeleteNotification();
            deleted_block_id = null;
        }
        if (e.type === 'change' && e.name === 'AMOUNT_LIMITS' &&
            e.newValue === '(min: 0.35 - max: 50000)' && is_reset_button_clicked) setResetButtonState(false);
    };

    const handleBlockDeleteNotification = () => {
        botNotification(notification_message().block_delete, {
            label: localize('Undo'),
            onClick: closeToast => { window.Blockly.derivWorkspace.undo(); closeToast?.(); },
        });
    };

    return (
        <>
            {active_tab === 1 && !is_preview_on_popup && (
                <div style={{ display: 'flex', gap: 8, padding: '12px 16px', flexWrap: 'wrap', borderBottom: '1px solid var(--general-section-1, #e5e7eb)' }}>
                    <button type='button' onClick={() => setShowHigherLowerHedge(false)} aria-pressed={!show_higher_lower_hedge} style={{ padding: '10px 16px', borderRadius: 8, border: '1px solid var(--border-normal, #d1d5db)', fontWeight: 600, background: !show_higher_lower_hedge ? 'var(--brand-red-coral, #ff444f)' : 'var(--general-main-1, #fff)', color: !show_higher_lower_hedge ? '#fff' : 'var(--text-prominent, #111827)' }}>Bot Builder</button>
                    <button type='button' onClick={() => setShowHigherLowerHedge(true)} aria-pressed={show_higher_lower_hedge} style={{ padding: '10px 16px', borderRadius: 8, border: '1px solid var(--border-normal, #d1d5db)', fontWeight: 700, background: show_higher_lower_hedge ? 'var(--brand-red-coral, #ff444f)' : 'var(--general-main-1, #fff)', color: show_higher_lower_hedge ? '#fff' : 'var(--text-prominent, #111827)' }}>Higher / Lower Hedge</button>
                </div>
            )}
            {active_tab === 1 && show_higher_lower_hedge && <HigherLowerHedge />}
            <div className={classNames('bot-builder', {
                'bot-builder--active': active_tab === 1 && !is_preview_on_popup,
                'bot-builder--inactive': is_preview_on_popup,
                'bot-builder--tour-active': active_tour,
            })}>
                <div id='scratch_div' ref={el_ref}><WorkspaceWrapper /></div>
            </div>
            {active_tab === 1 && <BotBuilderTourHandler is_mobile={!isDesktop} />}
            <LoadModal />
            <SaveModal />
            {is_open && <QuickStrategy1 />}
        </>
    );
});

export default BotBuilder;
