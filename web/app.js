const fileListElement = document.getElementById("fileList");
const emptyHintElement = document.getElementById("emptyHint");
const refreshButton = document.getElementById("refreshButton");
const chooseFolderButton = document.getElementById("chooseFolderButton");
const clearFolderButton = document.getElementById("clearFolderButton");
const folderStatus = document.getElementById("folderStatus");

const downloadProgressOverlay = document.getElementById("downloadProgressOverlay");
const downloadFileNameElement = document.getElementById("downloadFileName");
const downloadSpinner = document.getElementById("downloadSpinner");
const downloadProgressBar = document.getElementById("downloadProgressBar");
const downloadProgressText = document.getElementById("downloadProgressText");
const cancelDownloadButton = document.getElementById("cancelDownloadButton");
const downloadHint = document.getElementById("downloadHint");

let selectedDirectoryHandle = null;
let activeAbortController = null;

function formatBytes(bytes)
{
    if (bytes === 0)
    {
        return "0 B";
    }

    const units = ["B", "KB", "MB", "GB", "TB"];
    const index = Math.floor(Math.log(bytes) / Math.log(1024));
    const value = (bytes / Math.pow(1024, index)).toFixed(2);
    return `${value} ${units[index]}`;
}

function formatTime(isoString)
{
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime()))
    {
        return "-";
    }

    return date.toLocaleString("zh-CN");
}

function buildRow(file)
{
    const tr = document.createElement("tr");
    const nameCell = document.createElement("td");
    const sizeCell = document.createElement("td");
    const timeCell = document.createElement("td");
    const actionCell = document.createElement("td");

    nameCell.textContent = file.name;
    sizeCell.textContent = formatBytes(file.size);
    timeCell.textContent = formatTime(file.modTime);

    const downloadButton = document.createElement("button");
    downloadButton.className = "primary-button";
    downloadButton.textContent = "下载";
    downloadButton.addEventListener("click", async () =>
    {
        await startDownload(file.name);
    });
    actionCell.appendChild(downloadButton);

    tr.appendChild(nameCell);
    tr.appendChild(sizeCell);
    tr.appendChild(timeCell);
    tr.appendChild(actionCell);

    return tr;
}

function renderFiles(files)
{
    fileListElement.innerHTML = "";
    if (!files || files.length === 0)
    {
        emptyHintElement.classList.remove("hidden");
        return;
    }

    emptyHintElement.classList.add("hidden");
    files.forEach((file) =>
    {
        fileListElement.appendChild(buildRow(file));
    });
}

function setFolderStatus(text, showClear)
{
    folderStatus.textContent = text;
    if (showClear)
    {
        clearFolderButton.classList.remove("hidden");
    }
    else
    {
        clearFolderButton.classList.add("hidden");
    }
}

function showOverlay(fileName)
{
    downloadFileNameElement.textContent = fileName;
    downloadProgressBar.style.width = "0%";
    downloadProgressText.textContent = "0%";
    downloadHint.textContent = "";
    downloadSpinner.classList.remove("hidden");
    downloadProgressOverlay.classList.remove("hidden");
}

function hideOverlay()
{
    downloadProgressOverlay.classList.add("hidden");
    downloadSpinner.classList.add("hidden");
}

function updateProgress(receivedBytes, totalBytes)
{
    if (!totalBytes || totalBytes <= 0)
    {
        downloadProgressText.textContent = `${formatBytes(receivedBytes)}`;
        downloadProgressBar.classList.add("progress-bar-indeterminate");
        return;
    }

    downloadProgressBar.classList.remove("progress-bar-indeterminate");
    const percent = Math.min(100, Math.floor((receivedBytes / totalBytes) * 100));
    downloadProgressBar.style.width = `${percent}%`;
    downloadProgressText.textContent = `${percent}%`;
    if (percent >= 100)
    {
        downloadSpinner.classList.add("hidden");
    }
}

function supportsDirectoryPicker()
{
    return typeof window.showDirectoryPicker === "function" && window.isSecureContext === true;
}

async function chooseDirectory()
{
    if (!supportsDirectoryPicker())
    {
        setFolderStatus("当前连接不支持选择保存路径（仅在 https 或 localhost 可用）", false);
        return;
    }

    try
    {
        selectedDirectoryHandle = await window.showDirectoryPicker({ mode: "readwrite" });
        setFolderStatus("已选择保存位置（仅本次会话有效）", true);
    }
    catch (error)
    {
        selectedDirectoryHandle = null;
        setFolderStatus("未选择（将使用浏览器默认下载行为）", false);
    }
}

function clearDirectory()
{
    selectedDirectoryHandle = null;
    setFolderStatus("未选择（将使用浏览器默认下载行为）", false);
}

async function downloadToBrowser(fileName, abortSignal)
{
    const url = `/download/${encodeURIComponent(fileName)}`;
    const response = await fetch(url, { signal: abortSignal });
    if (!response.ok || !response.body)
    {
        throw new Error("download failed");
    }

    const total = parseInt(response.headers.get("Content-Length") || "0", 10);
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;

    while (true)
    {
        const result = await reader.read();
        if (result.done)
        {
            break;
        }

        chunks.push(result.value);
        received += result.value.byteLength;
        updateProgress(received, total);
    }

    updateProgress(received, total);
    const blob = new Blob(chunks);
    const objectUrl = URL.createObjectURL(blob);

    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = fileName;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(objectUrl);
}

async function downloadToDirectory(fileName, directoryHandle, abortSignal)
{
    const url = `/download/${encodeURIComponent(fileName)}`;
    const response = await fetch(url, { signal: abortSignal });
    if (!response.ok || !response.body)
    {
        throw new Error("download failed");
    }

    const total = parseInt(response.headers.get("Content-Length") || "0", 10);
    const reader = response.body.getReader();
    const fileHandle = await directoryHandle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    let received = 0;

    try
    {
        while (true)
        {
            const result = await reader.read();
            if (result.done)
            {
                break;
            }

            await writable.write(result.value);
            received += result.value.byteLength;
            updateProgress(received, total);
        }

        await writable.close();
        updateProgress(received, total);
    }
    catch (error)
    {
        try
        {
            await writable.abort();
        }
        catch (abortError)
        {
        }

        throw error;
    }
}

async function startDownload(fileName)
{
    if (activeAbortController)
    {
        return;
    }

    activeAbortController = new AbortController();
    showOverlay(fileName);

    if (!supportsDirectoryPicker())
    {
        downloadHint.textContent = "提示：当前连接无法选择保存路径，将使用浏览器默认保存行为";
    }

    try
    {
        if (selectedDirectoryHandle && supportsDirectoryPicker())
        {
            await downloadToDirectory(fileName, selectedDirectoryHandle, activeAbortController.signal);
        }
        else
        {
            await downloadToBrowser(fileName, activeAbortController.signal);
        }
    }
    catch (error)
    {
        if (activeAbortController && activeAbortController.signal && activeAbortController.signal.aborted)
        {
            downloadHint.textContent = "已取消";
        }
        else
        {
            downloadHint.textContent = "下载失败，请重试";
        }
    }
    finally
    {
        activeAbortController = null;
        setTimeout(() =>
        {
            hideOverlay();
        }, 500);
    }
}

async function loadFiles()
{
    const response = await fetch("/api/files");
    if (!response.ok)
    {
        renderFiles([]);
        return;
    }

    const files = await response.json();
    renderFiles(files);
}

function init()
{
    chooseFolderButton.addEventListener("click", async () =>
    {
        await chooseDirectory();
    });

    clearFolderButton.addEventListener("click", () =>
    {
        clearDirectory();
    });

    cancelDownloadButton.addEventListener("click", () =>
    {
        if (activeAbortController)
        {
            activeAbortController.abort();
        }
    });

    if (!supportsDirectoryPicker())
    {
        setFolderStatus("未选择（将使用浏览器默认下载行为）", false);
    }
    else
    {
        setFolderStatus("未选择（可选择一个保存文件夹）", false);
    }

    refreshButton.addEventListener("click", () =>
    {
        loadFiles();
    });

    loadFiles();
}

init();
