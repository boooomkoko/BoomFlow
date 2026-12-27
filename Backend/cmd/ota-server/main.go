package main

import (
	"context"
	"log"
	"net/http"
	"os/signal"
	"syscall"
	"time"

	"boomflow/backend/internal/config"
	"boomflow/backend/internal/httpapi"
	"boomflow/backend/internal/ota"
	"boomflow/backend/internal/plugins"
)

func main() {
	cfg, err := config.FromEnv()
	if err != nil {
		log.Fatalf("configuration error: %v", err)
	}

	otaService, err := ota.NewService(ota.ServiceConfig{
		DataDir:         cfg.DataDir,
		PublicBaseURL:   cfg.PublicBaseURL,
		DownloadBaseURL: cfg.DownloadBaseURL,
		ChunkSize:       cfg.ChunkSize,
		MaxUploadSize:   cfg.MaxUploadSize,
	})
	if err != nil {
		log.Fatalf("failed to initialize ota service: %v", err)
	}

	pluginService, err := plugins.NewService(plugins.ServiceConfig{
		DataDir: cfg.DataDir,
	})
	if err != nil {
		log.Fatalf("failed to initialize plugin catalog service: %v", err)
	}

	server := &http.Server{
		Addr:              cfg.HTTPAddr,
		Handler:           httpapi.NewRouterWithPlugins(cfg, otaService, pluginService),
		ReadTimeout:       30 * time.Second,
		ReadHeaderTimeout: 10 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		log.Printf("BoomFlow OTA server listening on %s", cfg.HTTPAddr)
		log.Printf("OTA public base URL: %s", cfg.PublicBaseURL)
		if cfg.DownloadBaseURL != "" {
			log.Printf("OTA download base URL: %s (latest.yml URLs will be rewritten)", cfg.DownloadBaseURL)
		}
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http server failed: %v", err)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	log.Printf("shutting down ota server...")
	if err := server.Shutdown(shutdownCtx); err != nil {
		log.Printf("shutdown error: %v", err)
	}
}
