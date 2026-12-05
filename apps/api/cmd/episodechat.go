package main

import (
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/episodechat"
	"github.com/q9labs/chalk/apps/api/internal/httpapi"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
)

// newEpisodeChat lists messages from Postgres alone. Without object storage a file's download URL answers 503
// chat.storage_unavailable, because there is no stored file to sign.
func newEpisodeChat(repository postgres.EpisodeChatRepository, storage *objectstorage.Service) httpapi.EpisodeChatService {
	var objects episodechat.ObjectStore
	if storage != nil {
		objects = *storage
	}
	return episodechat.NewService(repository, objects)
}
