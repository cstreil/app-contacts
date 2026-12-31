"use client";

import { Suspense } from "react";
import { AuthGuard } from "@mailflare/plugin-sdk/host/components/auth/auth-guard";
import { ComposeProvider } from "@mailflare/plugin-sdk/host/components/compose/compose-context";
import { FloatingComposer } from "@mailflare/plugin-sdk/host/components/compose/floating-composer";
import { LicenseIndicator } from "@mailflare/plugin-sdk/host/components/license-indicator";
import { MailSearchProvider } from "@mailflare/plugin-sdk/host/components/mail-search/mail-search-context";
import { MailboxProvider } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { MailboxSelector } from "@mailflare/plugin-sdk/host/components/mailbox-selector";
import { RouteTitle } from "@mailflare/plugin-sdk/host/components/route-title";
import { SettingsModal } from "@mailflare/plugin-sdk/host/components/settings/settings-modal";
import { ShortcutsProvider } from "@mailflare/plugin-sdk/host/components/shortcuts";
import { SidebarHeader } from "@mailflare/plugin-sdk/host/components/sidebar-header";
import { SidebarProvider } from "@mailflare/plugin-sdk/host/components/sidebar-state";
import { SkipToContent } from "@mailflare/plugin-sdk/host/components/skip-to-content";
import { AppPageGate } from "@mailflare/plugin-sdk/host/plugins/app-page-gate";

/** The Contacts app's own frame: the app rail, a quiet header and the full-width grey canvas, with no mail folders. */
export default function ContactsLayout({ children }: { children: React.ReactNode }) {
	return (
		<AuthGuard>
			<SidebarProvider mobileOverlay>
				<MailboxProvider>
					<ComposeProvider>
						<MailSearchProvider>
							<ShortcutsProvider>
								<RouteTitle />
								<div className="safe-area grid h-dvh grid-cols-[minmax(0,1fr)] overflow-hidden bg-canvas">
									<SkipToContent />
									<div className="flex min-h-0 min-w-0 flex-col">
										<header className="flex h-16 w-full shrink-0 items-center gap-3 px-3 text-sm md:px-4">
											<div className="flex min-w-0 shrink-0 items-center">
												<SidebarHeader href="/inbox" />
											</div>
											<div className="min-w-0 flex-1" />
											<LicenseIndicator />
											<div className="flex shrink-0 items-center gap-1">
												<Suspense fallback={null}><SettingsModal /></Suspense>
												<MailboxSelector />
											</div>
										</header>
										<div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
											<main id="main-content" tabIndex={-1} className="focus:outline-none min-h-0 min-w-0 flex-1 overflow-hidden bg-canvas overscroll-contain">
												<div className="h-full min-h-0">
													<AppPageGate app="app-contacts">{children}</AppPageGate>
												</div>
											</main>
										</div>
									</div>
									<FloatingComposer />
								</div>
							</ShortcutsProvider>
						</MailSearchProvider>
					</ComposeProvider>
				</MailboxProvider>
			</SidebarProvider>
		</AuthGuard>
	);
}
