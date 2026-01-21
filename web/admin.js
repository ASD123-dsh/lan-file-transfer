const fileListElement = document.getElementById("fileList");
const emptyHintElement = document.getElementById("emptyHint");
const uploadForm = document.getElementById("uploadForm");
const fileInput = document.getElementById("fileInput");

// 上传进度相关元素
const uploadOverlay = document.getElementById("uploadOverlay");
const uploadFileName = document.getElementById("uploadFileName");
const uploadProgressBar = document.getElementById("uploadProgressBar");
const uploadProgressText = document.getElementById("uploadProgressText");
const cancelUploadButton = document.getElementById("cancelUploadButton");

let uploadXHR = null;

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

    const deleteButton = document.createElement("button");
    deleteButton.className = "danger-button";
    deleteButton.textContent = "删除";
    deleteButton.addEventListener("click", async () =>
    {
        if (confirm(`确定要删除 ${file.name} 吗？`))
        {
            await deleteFile(file.name);
        }
    });

    actionCell.appendChild(deleteButton);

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

async function deleteFile(name)
{
    const response = await fetch(`/api/files/${encodeURIComponent(name)}`,
    {
        method: "DELETE"
    });

    if (!response.ok)
    {
        return;
    }

    await loadFiles();
}

function showUploadProgress(fileName)
{
    uploadFileName.textContent = fileName;
    uploadProgressBar.style.width = "0%";
    uploadProgressText.textContent = "0%";
    uploadOverlay.classList.remove("hidden");
}

function hideUploadProgress()
{
    uploadOverlay.classList.add("hidden");
    uploadXHR = null;
}

function updateUploadProgress(percent)
{
    uploadProgressBar.style.width = `${percent}%`;
    uploadProgressText.textContent = `${percent}%`;
}

function uploadFile(file)
{
    return new Promise((resolve, reject) =>
    {
        const formData = new FormData();
        formData.append("file", file);

        uploadXHR = new XMLHttpRequest();
        uploadXHR.open("POST", "/api/upload", true);

        uploadXHR.upload.onprogress = (event) =>
        {
            if (event.lengthComputable)
            {
                const percent = Math.round((event.loaded / event.total) * 100);
                updateUploadProgress(percent);
            }
        };

        uploadXHR.onload = () =>
        {
            if (uploadXHR.status >= 200 && uploadXHR.status < 300)
            {
                resolve();
            }
            else
            {
                reject(new Error("Upload failed"));
            }
        };

        uploadXHR.onerror = () =>
        {
            reject(new Error("Network error"));
        };

        uploadXHR.onabort = () =>
        {
            reject(new Error("Aborted"));
        };

        uploadXHR.send(formData);
    });
}

function init()
{
    uploadForm.addEventListener("submit", async (event) =>
    {
        event.preventDefault();
        if (!fileInput.files || fileInput.files.length === 0)
        {
            alert("请选择文件");
            return;
        }

        const file = fileInput.files[0];
        showUploadProgress(file.name);

        try
        {
            await uploadFile(file);
            alert("上传成功");
            fileInput.value = "";
            await loadFiles();
        }
        catch (error)
        {
            if (error.message !== "Aborted")
            {
                alert("上传失败: " + error.message);
            }
        }
        finally
        {
            hideUploadProgress();
        }
    });

    cancelUploadButton.addEventListener("click", () =>
    {
        if (uploadXHR)
        {
            uploadXHR.abort();
            hideUploadProgress();
        }
    });

    loadFiles();
}

init();
