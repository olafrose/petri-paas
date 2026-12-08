"use client";

import type { DeploymentStatus, EnvEntry } from "@petri/contracts";
import { useRouter } from "next/navigation";
import { type FormEvent, Fragment, useState } from "react";
import { Button, MarginNote } from "../../../../components/notebook/index.tsx";
import { apiSend } from "../../../../lib/client-api.ts";
import { type EnvRow, envInput, rowsFrom } from "../../../../lib/env.ts";
import styles from "../../dashboard.module.css";
import { EnvEditor } from "../env-editor.tsx";

/**
 * The app's settings, and a form to change them. A change reaches the
 * app when its container is created next; until then, a note says so and
 * offers the restart (or, if stopped, Start applies it).
 */
export function EnvSection({
	id,
	env,
	pending,
	status,
	canRestart,
	changeable,
	services,
}: {
	id: string;
	env: EnvEntry[];
	/** A Compose app's services: settings can be for one of them. */
	services: string[];
	/** Changed since the app was started (`envPending`). */
	pending: boolean;
	status: DeploymentStatus;
	canRestart: boolean;
	changeable: boolean;
}) {
	const router = useRouter();
	const [editing, setEditing] = useState(false);
	const [rows, setRows] = useState<EnvRow[]>([]);
	const [busy, setBusy] = useState<"save" | "restart" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [fields, setFields] = useState<Record<string, string>>({});

	function edit() {
		setRows(rowsFrom(env));
		setError(null);
		setFields({});
		setEditing(true);
	}

	async function save(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setBusy("save");
		setError(null);
		setFields({});
		const result = await apiSend("PUT", `/api/v1/deployments/${id}/env`, {
			env: envInput(rows),
		});
		setBusy(null);
		if (!result.ok) {
			setError(result.message);
			setFields(result.fields);
			return;
		}
		setEditing(false);
		router.refresh();
	}

	async function restart() {
		setBusy("restart");
		setError(null);
		const result = await apiSend("POST", `/api/v1/deployments/${id}/restart`);
		setBusy(null);
		if (!result.ok) setError(result.message);
		router.refresh();
	}

	const note = pending && (
		<p>
			<MarginNote>settings changed</MarginNote>{" "}
			<span className={styles.soft}>
				{status === "stopped"
					? "— Start applies them"
					: "— the app still runs with the previous ones until it restarts"}
			</span>{" "}
			{canRestart && (
				<Button onClick={restart} disabled={busy !== null}>
					{busy === "restart" ? "Restarting…" : "Restart"}
				</Button>
			)}
		</p>
	);

	if (editing) {
		return (
			<form className={styles.form} method="post" onSubmit={save} noValidate>
				<EnvEditor
					rows={rows}
					onChange={setRows}
					errors={fields}
					disabled={busy !== null}
					services={services}
				/>
				{error && (
					<p role="alert" className={styles.error}>
						{error}
					</p>
				)}
				<div>
					<Button type="submit" disabled={busy !== null}>
						{busy === "save" ? "Saving…" : "Save settings"}
					</Button>{" "}
					<Button
						variant="secondary"
						onClick={() => setEditing(false)}
						disabled={busy !== null}
					>
						Cancel
					</Button>
				</div>
			</form>
		);
	}

	return (
		<>
			{env.length === 0 ? (
				<p className={styles.soft}>
					None. The app gets only <code>PORT</code>.
				</p>
			) : (
				<dl className={styles.facts}>
					{env.map((entry) => (
						<Fragment key={entry.name}>
							<dt>
								<code>{entry.name}</code>
							</dt>
							<dd>
								{entry.secret ? (
									<span className={styles.soft}>secret, set</span>
								) : (
									<code>{entry.value}</code>
								)}
							</dd>
						</Fragment>
					))}
				</dl>
			)}
			{note}
			{error && (
				<p role="alert" className={styles.error}>
					{error}
				</p>
			)}
			{changeable && (
				<div>
					<Button variant="secondary" onClick={edit}>
						Edit settings
					</Button>
				</div>
			)}
		</>
	);
}
