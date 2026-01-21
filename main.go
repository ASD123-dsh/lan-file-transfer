package main

import (
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

//go:embed web/*
var embeddedWebFS embed.FS

type ServerConfig struct {
	Port          int
	ShareDir      string
	MaxUploadSize int64
	OpenBrowser   bool
}

type FileItem struct {
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	ModTime string `json:"modTime"`
}

func main() {
	config := parseFlags()
	err := ensureDir(config.ShareDir)
	if err != nil {
		panic(err)
	}

	webRoot, err := fs.Sub(embeddedWebFS, "web")
	if err != nil {
		panic(err)
	}

	server := &http.Server{
		Addr:         ":" + strconv.Itoa(config.Port),
		Handler:      buildMux(config, webRoot),
		ReadTimeout:  30 * time.Second,
		WriteTimeout: 30 * time.Second,
		IdleTimeout:  60 * time.Second,
	}

	printAccessURLs(config.Port)
	if config.OpenBrowser {
		go func() {
			time.Sleep(250 * time.Millisecond)
			openBrowser("http://localhost:" + strconv.Itoa(config.Port) + "/")
		}()
	}
	err = server.ListenAndServe()
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		panic(err)
	}
}

func parseFlags() ServerConfig {
	port := flag.Int("port", 8080, "server port")
	defaultDir := defaultShareDir()
	dir := flag.String("dir", defaultDir, "share directory")
	maxSize := flag.Int64("max-upload", 1024*1024*1024, "max upload size in bytes")
	open := flag.Bool("open", true, "open browser automatically")
	flag.Parse()

	return ServerConfig{
		Port:          *port,
		ShareDir:      *dir,
		MaxUploadSize: *maxSize,
		OpenBrowser:   *open,
	}
}

func defaultShareDir() string {
	exePath, err := os.Executable()
	if err != nil {
		return "share"
	}

	exeDir := filepath.Dir(exePath)
	return filepath.Join(exeDir, "share")
}

func openBrowser(url string) {
	var cmd *exec.Cmd

	if runtime.GOOS == "windows" {
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	} else if runtime.GOOS == "darwin" {
		cmd = exec.Command("open", url)
	} else {
		cmd = exec.Command("xdg-open", url)
	}

	_ = cmd.Start()
}

func buildMux(config ServerConfig, webRoot fs.FS) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/", serveEmbeddedFile(webRoot, "index.html"))
	mux.HandleFunc("/admin", serveEmbeddedFile(webRoot, "admin.html"))
	mux.HandleFunc("/api/files", handleListFiles(config))
	mux.HandleFunc("/api/files/", handleDeleteFile(config))
	mux.HandleFunc("/api/upload", handleUpload(config))
	mux.HandleFunc("/download/", handleDownload(config))

	staticServer := http.FileServer(http.FS(webRoot))
	mux.Handle("/static/", http.StripPrefix("/static/", staticServer))
	return mux
}

func serveEmbeddedFile(webRoot fs.FS, name string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.NotFound(w, r)
			return
		}

		data, err := fs.ReadFile(webRoot, name)
		if err != nil {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}

		contentType := mime.TypeByExtension(filepath.Ext(name))
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	}
}

func handleListFiles(config ServerConfig) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.NotFound(w, r)
			return
		}

		items, err := listFiles(config.ShareDir)
		if err != nil {
			http.Error(w, "read files failed", http.StatusInternalServerError)
			return
		}

		writeJSON(w, items)
	}
}

func handleDownload(config ServerConfig) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.NotFound(w, r)
			return
		}

		name := strings.TrimPrefix(r.URL.Path, "/download/")
		safeName, err := sanitizeFileName(name)
		if err != nil {
			http.Error(w, "invalid file", http.StatusBadRequest)
			return
		}

		clientIP := getClientIP(r)
		log.Printf("[下载] 开始: %s (IP: %s)\n", safeName, clientIP)

		startTime := time.Now()
		filePath := filepath.Join(config.ShareDir, safeName)

		lw := &LoggingResponseWriter{ResponseWriter: w, StatusCode: http.StatusOK}
		http.ServeFile(lw, r, filePath)

		duration := time.Since(startTime)
		log.Printf("[下载] 结束: %s (IP: %s, 状态: %d, 大小: %s, 耗时: %v)\n",
			safeName, clientIP, lw.StatusCode, formatBytes(lw.BytesWritten), duration)
	}
}

func handleUpload(config ServerConfig) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}

		clientIP := getClientIP(r)

		r.Body = http.MaxBytesReader(w, r.Body, config.MaxUploadSize)
		err := r.ParseMultipartForm(32 << 20)
		if err != nil {
			log.Printf("[上传] 失败: %v (IP: %s)\n", err, clientIP)
			http.Error(w, "invalid upload", http.StatusBadRequest)
			return
		}

		file, header, err := r.FormFile("file")
		if err != nil {
			http.Error(w, "missing file", http.StatusBadRequest)
			return
		}
		defer func() {
			_ = file.Close()
		}()

		safeName, err := sanitizeFileName(header.Filename)
		if err != nil {
			http.Error(w, "invalid filename", http.StatusBadRequest)
			return
		}

		log.Printf("[上传] 开始: %s (IP: %s, 大小: %s)\n", safeName, clientIP, formatBytes(header.Size))

		targetPath := filepath.Join(config.ShareDir, safeName)
		out, err := os.Create(targetPath)
		if err != nil {
			log.Printf("[上传] 创建文件失败: %v (IP: %s)\n", err, clientIP)
			http.Error(w, "save failed", http.StatusInternalServerError)
			return
		}
		defer func() {
			_ = out.Close()
		}()

		pr := &ProgressReader{
			Reader:   file,
			Total:    header.Size,
			IP:       clientIP,
			Filename: safeName,
		}

		_, err = io.Copy(out, pr)
		if err != nil {
			log.Printf("[上传] 写入失败: %v (IP: %s)\n", err, clientIP)
			http.Error(w, "save failed", http.StatusInternalServerError)
			return
		}

		log.Printf("[上传] 完成: %s (IP: %s)\n", safeName, clientIP)
		writeJSON(w, map[string]string{"name": safeName})
	}
}

func handleDeleteFile(config ServerConfig) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodDelete {
			http.NotFound(w, r)
			return
		}

		name := strings.TrimPrefix(r.URL.Path, "/api/files/")
		safeName, err := sanitizeFileName(name)
		if err != nil {
			http.Error(w, "invalid file", http.StatusBadRequest)
			return
		}

		clientIP := getClientIP(r)
		log.Printf("[删除] 文件: %s (IP: %s)\n", safeName, clientIP)

		filePath := filepath.Join(config.ShareDir, safeName)
		err = os.Remove(filePath)
		if err != nil {
			log.Printf("[删除] 失败: %v (IP: %s)\n", err, clientIP)
			http.Error(w, "delete failed", http.StatusInternalServerError)
			return
		}

		writeJSON(w, map[string]string{"deleted": safeName})
	}
}

// 辅助工具

func getClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func formatBytes(bytes int64) string {
	if bytes == 0 {
		return "0 B"
	}
	units := []string{"B", "KB", "MB", "GB", "TB"}
	i := 0
	v := float64(bytes)
	for v >= 1024 && i < len(units)-1 {
		v /= 1024
		i++
	}
	return strconv.FormatFloat(v, 'f', 2, 64) + " " + units[i]
}

// ProgressReader 用于监控上传进度
type ProgressReader struct {
	Reader   io.Reader
	Total    int64
	Current  int64
	LastLog  int64
	IP       string
	Filename string
}

func (pr *ProgressReader) Read(p []byte) (n int, err error) {
	n, err = pr.Reader.Read(p)
	pr.Current += int64(n)

	if pr.Total > 0 {
		pct := pr.Current * 100 / pr.Total
		// 每 10% 打印一次日志
		if pct/10 > pr.LastLog/10 {
			log.Printf("[上传] %s 进度: %d%% (%s/%s) (IP: %s)\n",
				pr.Filename, pct, formatBytes(pr.Current), formatBytes(pr.Total), pr.IP)
			pr.LastLog = pct
		}
	}
	return
}

// LoggingResponseWriter 用于监控下载响应
type LoggingResponseWriter struct {
	http.ResponseWriter
	StatusCode   int
	BytesWritten int64
}

func (lrw *LoggingResponseWriter) WriteHeader(code int) {
	lrw.StatusCode = code
	lrw.ResponseWriter.WriteHeader(code)
}

func (lrw *LoggingResponseWriter) Write(b []byte) (int, error) {
	n, err := lrw.ResponseWriter.Write(b)
	lrw.BytesWritten += int64(n)
	return n, err
}

func listFiles(shareDir string) ([]FileItem, error) {
	entries, err := os.ReadDir(shareDir)
	if err != nil {
		return nil, err
	}

	items := make([]FileItem, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}

		info, err := entry.Info()
		if err != nil {
			continue
		}

		items = append(items, FileItem{
			Name:    info.Name(),
			Size:    info.Size(),
			ModTime: info.ModTime().UTC().Format(time.RFC3339),
		})
	}

	sort.Slice(items, func(i, j int) bool {
		return items[i].ModTime > items[j].ModTime
	})

	return items, nil
}

func sanitizeFileName(name string) (string, error) {
	if name == "" {
		return "", errors.New("empty")
	}

	cleaned := path.Clean("/" + name)
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "." || cleaned == "" {
		return "", errors.New("invalid")
	}

	if strings.Contains(cleaned, "/") || strings.Contains(cleaned, "\\") {
		return "", errors.New("invalid")
	}

	return cleaned, nil
}

func ensureDir(dir string) error {
	info, err := os.Stat(dir)
	if err == nil && info.IsDir() {
		return nil
	}

	if err == nil {
		return errors.New("share path is not a directory")
	}

	if !os.IsNotExist(err) {
		return err
	}

	return os.MkdirAll(dir, 0755)
}

func writeJSON(w http.ResponseWriter, value interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	encoder := json.NewEncoder(w)
	_ = encoder.Encode(value)
}

func printAccessURLs(port int) {
	addresses := getLocalIPv4()
	if len(addresses) == 0 {
		addresses = []string{"localhost"}
	}

	for _, addr := range addresses {
		_, _ = os.Stdout.WriteString("访问地址: http://" + addr + ":" + strconv.Itoa(port) + "\n")
	}
}

func getLocalIPv4() []string {
	results := []string{}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return results
	}

	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if !ok {
			continue
		}

		ip := ipNet.IP
		if ip == nil || ip.To4() == nil {
			continue
		}

		if ip.IsLoopback() {
			continue
		}

		results = append(results, ip.String())
	}

	return results
}
