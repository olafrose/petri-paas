"use client";

import { Button } from "../../../components/notebook/index.tsx";
import { type EnvRow, emptyRow } from "../../../lib/env.ts";
import styles from "../dashboard.module.css";

/**
 * Edits an app's settings: environment variables, some of them secret.
 * A secret that is already set shows no value; left empty, it keeps it.
 * `errors` are the API's, by path (`env.0.name`). For an app from a
 * Compose file, each setting is for all `services` or one of them.
 */
export function EnvEditor({
	rows,
	onChange,
	errors,
	disabled,
	services = [],
}: {
	rows: EnvRow[];
	onChange: (rows: EnvRow[]) => void;
	errors: Record<string, string>;
	disabled?: boolean;
	services?: string[];
}) {
	const update = (key: string, change: Partial<EnvRow>) =>
		onChange(
			rows.map((row) => (row.key === key ? { ...row, ...change } : row)),
		);

	return (
		<fieldset className={styles.group} disabled={disabled}>
			<legend>Settings</legend>
			<span className={styles.soft}>
				Environment variables of the app. Culture URLs are public: demo data
				only. Secrets are stored encrypted, never shown again, and masked in the
				app's output.
			</span>
			{rows.map((row, index) => {
				const error =
					errors[`env.${index}.name`] ??
					errors[`env.${index}.value`] ??
					errors[`env.${index}`];
				return (
					<div key={row.key} className={styles.envRow}>
						<input
							aria-label={`Name ${index + 1}`}
							value={row.name}
							placeholder="NAME"
							autoComplete="off"
							spellCheck={false}
							onChange={(event) =>
								update(row.key, { name: event.target.value })
							}
							aria-invalid={error ? true : undefined}
						/>
						<input
							aria-label={`Value ${index + 1}`}
							type={row.secret ? "password" : "text"}
							value={row.value}
							placeholder={row.stored ? "unchanged" : "value"}
							autoComplete={row.secret ? "new-password" : "off"}
							spellCheck={false}
							onChange={(event) =>
								update(row.key, { value: event.target.value })
							}
						/>
						{(services.length > 0 || row.service) && (
							<select
								aria-label={`Service ${index + 1}`}
								value={row.service}
								onChange={(event) =>
									update(row.key, { service: event.target.value })
								}
							>
								<option value="">all services</option>
								{[
									...new Set([
										...services,
										...(row.service ? [row.service] : []),
									]),
								].map((service) => (
									<option key={service} value={service}>
										{service}
									</option>
								))}
							</select>
						)}
						<label className={styles.radio}>
							<input
								type="checkbox"
								checked={row.secret}
								onChange={(event) =>
									update(row.key, {
										secret: event.target.checked,
										// A stored secret made plain must be given anew.
										stored: event.target.checked && row.stored,
									})
								}
							/>
							secret
						</label>
						<Button
							variant="secondary"
							aria-label={`Remove ${row.name || `setting ${index + 1}`}`}
							onClick={() =>
								onChange(rows.filter((other) => other.key !== row.key))
							}
						>
							×
						</Button>
						{error && (
							<span role="alert" className={styles.error}>
								{row.name || `Setting ${index + 1}`}: {error}
							</span>
						)}
					</div>
				);
			})}
			<div>
				<Button
					variant="secondary"
					onClick={() => onChange([...rows, emptyRow()])}
				>
					Add setting
				</Button>
			</div>
		</fieldset>
	);
}
