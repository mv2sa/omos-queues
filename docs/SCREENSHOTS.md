# OMOS queues screenshots

All screenshots and demos use dark mode and synthetic data in an isolated stock OpenChamber host. No real user settings or live configuration are shown.

The native extension settings stills show OMOS queues 0.3.6 in OpenChamber 2.11.1, and the refreshed editor and Work Status stills show OMOS queues 0.3.5 in OpenChamber 2.11.0, captured at 1280 × 800 on desktop and 390 × 844 on an emulated phone. Earlier picker, phone review, and installation demos remain from OMOS queues 0.3.1 in OpenChamber 2.7.3. The phone captures are browser emulation, not a physical-device test.

## Native extension settings (OpenChamber 2.11.1+)

Configure the OMOS file path, OpenCode executable, working directory, optional config directory, and native model picker preference directly from **Settings → Extensions → OMOS queues**.

![Dark desktop OpenChamber Extensions settings showing OMOS queues native configuration fields and model picker toggle.](screenshots/native-settings-desktop.png)

<img src="screenshots/native-settings-phone.png" alt="Dark OpenChamber Extensions settings on an emulated phone showing OMOS queues native configuration fields." width="390">

## Queue editor on desktop

Fallback models are listed in order, with variant, reorder, JSON export/import, and guarded close controls.

![Dark desktop queue editor showing model positions with variant, reorder, JSON, and close controls.](screenshots/queue-editor-desktop.png)

## Work Status card on desktop

The zero-iframe Work Status section reports configuration readiness, active preset and queue counts, and pending stored drafts.

<img src="screenshots/work-status-desktop.png" alt="Dark Work Status OMOS queues section showing Ready config status, active preset count, and pending draft count." width="320">

## Queue editor on an emulated phone

<img src="screenshots/queue-editor-phone.png" alt="Dark queue editor on an emulated phone showing queue navigation, JSON, and model position cards." width="390">

## Model picker on desktop

The picker lets you search for a model to use in the selected queue position.

![Dark desktop model picker with a search field above available models and favorite stars.](screenshots/model-picker-desktop.png)

## Review on an emulated phone

The review shows what will change, with **Back to editing** and **Confirm and save** fixed at the bottom of the phone viewport.

![Dark review on an emulated phone showing added and removed configuration lines above the fixed editing and save actions.](screenshots/review-phone.png)

## Feature demos

Both demos stop before saving; the configuration file stays unchanged.

### Find a model

Open the picker, filter the list, and choose a model to stage it in the selected queue position.

<details>
<summary>Show the model picker GIF</summary>

![The model picker opens, narrows the results as a filter is entered, and stages the selected model in the queue.](screenshots/find-a-model.gif)

</details>

### Copy a queue and review the diff

Copy one queue and confirm the paste into another. Open **Review changes** to see the diff, then choose **Back to editing** without saving.

<details>
<summary>Show the copy and review GIF</summary>

![A queue is copied and pasted into another queue, the diff opens, and Back to editing returns to the draft without saving.](screenshots/copy-and-review.gif)

</details>

## Install the ZIP

These demos show a locally built ZIP being installed in an isolated OpenChamber instance with synthetic data.

### Upload the ZIP

Go to **Settings → Extensions → Add extension**. Use **Browse ZIP archive** to upload `dist/omos-queues-<version>.zip`.

<details>
<summary>Show the ZIP upload GIF</summary>

![OpenChamber's dark Extensions settings show Add extension, then list OMOS queues after the ZIP uploads.](screenshots/install-zip.gif)

</details>

### Approve the service and open the extension

Choose **Allow and enable** for the local service only if you trust the code, then open **OMOS queues**.

<details>
<summary>Show the service approval and first launch GIF</summary>

![The local service capability is explicitly approved in OpenChamber, then the installed OMOS queues editor opens.](screenshots/open-installed-extension.gif)

</details>
